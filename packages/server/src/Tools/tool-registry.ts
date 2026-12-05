import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import { Guard } from "./safety/guard.js";
import { execHardened } from "./safety/hardened-exec.js";
import { globalBroker } from "../shared/sockets/register-socket-server.js";
import { getDb } from "../shared/config/database.js";
import { registerBrowserTools } from "./browser-tools.js";
import { registerInstructionTools } from "./instruction-tools.js";
import type { ToolDefinition, ToolResult, ToolExecutionContext } from "./tool-types.js";

// TOOL-1 · Honest tools — flag-gated rollback: when disabled the tools are
// unregistered rather than faked (spec rollback). Flags default true.
function isQueryDatabaseEnabled(): boolean {
  const raw = process.env.QUERY_DATABASE_ENABLED?.trim().toLowerCase();
  if (raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  return true;
}
function isSchedulerEnabled(): boolean {
  const raw = process.env.SYSTEM_SCHEDULER_ENABLED?.trim().toLowerCase();
  if (raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  return true;
}

// query_database allowlist — spec: agents, channels, messages, channel_index, token_usage_log
const QUERY_ALLOWED_TABLES = new Set<string>([
  "agents",
  "channels",
  "messages",
  "channel_index",
  "token_usage_log",
]);
const QUERY_BLOCKED_RE =
  /\b(insert|update|delete|drop|create|alter|truncate|grant|revoke|call|execute|vacuum|reindex|cluster|comment|copy|load|security|do)\b/i;
// 2026-09-26 audit fix: file-read / DB-link / config-exfil functions are not
// verbs, so QUERY_BLOCKED_RE missed `SELECT lo_export(…) FROM agents` and
// `WHERE name = pg_read_file(…)`. Blocked regardless of how harmless the
// statement's shape looks.
const QUERY_FUNC_BLOCKED_RE =
  /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_ls_logdir|pg_ls_waldir|pg_current_logfile|pg_stat_file|pg_logdir_error|pg_sleep|lo_get|lo_put|lo_import|lo_export|dblink(?:_\w+)?|query_to_xml\w*|current_setting|set_config|pg_terminate_backend|pg_cancel_backend)\b/i;

const SQL_CLAUSE_STOP_RE =
  /^(?:where|group|having|order|limit|offset|fetch|union|intersect|except|for|window|inner|left|right|full|cross|natural|join|on|using)\b/i;

function maskSingleQuotedStrings(rawSql: string): string {
  if (/\$\$|\$[A-Za-z_]\w*\$/.test(rawSql)) {
    throw new Error("Dollar-quoted strings are not allowed in read-only queries.");
  }
  if (/\bE'/i.test(rawSql)) {
    throw new Error("Escape string literals (E'...') are not allowed in read-only queries.");
  }
  const masked = rawSql.replace(/'(?:[^']|'')*'/g, "''");
  if (masked.replace(/''/g, "").includes("'")) {
    throw new Error("Invalid SQL: unterminated string literal.");
  }
  return masked;
}

function extractTableNames(maskedSql: string): string[] {
  const out: string[] = [];
  // Strict FROM/JOIN parser: handles schema-qualified, quoted, aliased, and
  // comma-separated lists (e.g. `FROM agents a, api_keys b`), while rejecting
  // subqueries `(SELECT ...)` and table-valued functions in FROM/JOIN.
  const clauseRe = /\b(?:from|join)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = clauseRe.exec(maskedSql))) {
    let pos = m.index + m[0].length;
    for (;;) {
      while (pos < maskedSql.length && /\s/.test(maskedSql[pos])) pos++;
      const rest = maskedSql.slice(pos);
      if (!rest || rest[0] === "(") {
        throw new Error("Subqueries in FROM/JOIN are not allowed.");
      }
      if (/^lateral\b/i.test(rest)) {
        throw new Error("LATERAL expressions in FROM/JOIN are not allowed.");
      }
      if (/^only\b/i.test(rest)) {
        throw new Error("ONLY keyword in FROM/JOIN is not allowed.");
      }
      const identMatch = rest.match(
        /^((?:"[^"]+"|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|[\w$]+))?)/,
      );
      if (!identMatch) {
        throw new Error("Unrecognized table expression in FROM/JOIN.");
      }
      const rawIdent = identMatch[1];
      pos += identMatch[0].length;

      const afterIdentRaw = maskedSql.slice(pos);
      const wsLen = afterIdentRaw.match(/^\s*/)?.[0].length ?? 0;
      if (afterIdentRaw[wsLen] === "(") {
        throw new Error(`Table functions in FROM/JOIN are not allowed: "${rawIdent}".`);
      }

      const segments = rawIdent.split(".").map((s) => s.trim().replace(/^"|"$/g, ""));
      const base = segments[segments.length - 1]?.toLowerCase() ?? "";
      if (!base || !QUERY_ALLOWED_TABLES.has(base)) {
        throw new Error(
          `Table not allowed: "${rawIdent}" — allowed: ${Array.from(QUERY_ALLOWED_TABLES).join(", ")}`,
        );
      }
      out.push(base);

      // Consume optional `[AS] alias` without eating a trailing SQL clause keyword.
      const afterIdent = maskedSql.slice(pos);
      const asAliasMatch = afterIdent.match(/^\s+as\s+(?:"[^"]+"|[\w$]+)/i);
      if (asAliasMatch) {
        pos += asAliasMatch[0].length;
      } else {
        const bareAliasMatch = afterIdent.match(/^\s+("[^"]+"|[\w$]+)/);
        if (bareAliasMatch && !SQL_CLAUSE_STOP_RE.test(bareAliasMatch[1])) {
          pos += bareAliasMatch[0].length;
        }
      }

      while (pos < maskedSql.length && /\s/.test(maskedSql[pos])) pos++;
      if (pos >= maskedSql.length) break;
      if (maskedSql[pos] === ",") {
        pos += 1;
        continue;
      }
      const tail = maskedSql.slice(pos);
      if (tail[0] === ")" || SQL_CLAUSE_STOP_RE.test(tail)) {
        break;
      }
      throw new Error(`Unexpected token after table "${rawIdent}" in FROM/JOIN.`);
    }
    clauseRe.lastIndex = pos;
  }
  return out;
}

function stripTrailingSemicolons(s: string): string {
  return s.trim().replace(/;+\s*$/, "");
}

function hasMultipleStatements(sql: string): boolean {
  const stripped = stripTrailingSemicolons(sql);
  return stripped.includes(";");
}

// Channel-mount-aware root lives in tool-root.ts (see that file for why).
// Re-exported here so existing importers keep their single entry point.
import { resolveToolRoot } from "./tool-root.js";
export { resolveToolRoot };

/**
 * TOLS-02: FS mutation handlers must refuse once the executor's combined
 * caller/timeout signal has fired — the race may already have reported
 * failure, and a late mutation would still land on disk.
 */
function assertNotAborted(ctx: ToolExecutionContext | undefined, toolId: string): void {
  if (ctx?.abortSignal?.aborted) {
    throw new Error(`Tool "${toolId}" aborted — refusing filesystem mutation after the executor race settled.`);
  }
}

export class ToolRegistry {
  private tools: Map<string, ToolDefinition> = new Map();

  constructor() {
    this.registerNativeTools();
  }

  register(tool: ToolDefinition, opts?: { overwrite?: boolean }): void {
    if (!tool?.name) throw new Error("Tool registration requires def.name");
    // Loud (not silent) overwrite. Tests legitimately swap probes onto the
    // shared singleton and reconnects re-register, so same-registry replaces
    // only warn. The one hard refusal is an MCP server squatting a NATIVE
    // tool name (e.g. a compromised server shadowing "read_file"): that needs
    // an explicit opt-in, never an accident.
    if (this.tools.has(tool.name) && !opts?.overwrite) {
      const prev = this.tools.get(tool.name);
      const prevId = `${prev?.sourceType ?? "?"}:${prev?.sourceId ?? prev?.id ?? "?"}`;
      const nextId = `${tool.sourceType}:${tool.sourceId ?? tool.id}`;
      if (prev?.sourceType === "native" && tool.sourceType === "mcp") {
        throw new Error(`Tool "${tool.name}" is native (${prevId}) — refusing MCP shadow ${nextId} (pass { overwrite: true } to replace).`);
      }
      console.warn(`[tools] re-registering "${tool.name}": ${prevId} -> ${nextId}.`);
    }
    this.tools.set(tool.name, tool);
  }

  unregister(toolName: string): boolean {
    return this.tools.delete(toolName);
  }

  get(toolName: string): ToolDefinition | undefined {
    return this.tools.get(toolName);
  }

  has(toolName: string): boolean {
    return this.tools.has(toolName);
  }

  list(filters?: { category?: string; authLevel?: number }): ToolDefinition[] {
    let all = Array.from(this.tools.values());
    if (filters?.category) {
      all = all.filter(t => t.category === filters.category);
    }
    if (filters?.authLevel !== undefined) {
      // Fail-closed default: a tool without an explicit authLevelRequired is
      // treated as L0-only (same as authLevelRequired: 0), never as universal.
      all = all.filter(t => (t.authLevelRequired ?? 0) <= filters.authLevel!);
    }
    return all;
  }

  private registerNativeTools(): void {
    // 1. Filesystem: read_file
    this.register({
      id: "read_file",
      name: "read_file",
      displayName: "Read File",
      description: "Reads the text contents of a file inside the sandboxed workspace directory.",
      category: "filesystem",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path relative to workspace" }
        },
        required: ["path"]
      },
      dangerLevel: "safe",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        try {
          const resolved = await Guard.validatePath(args.path, await resolveToolRoot(ctx));
          const MAX_READ_BYTES = 1_048_576; // 1MB — same cap as read_workspace_local
          const st = await fs.stat(resolved).catch(() => null);
          if (st && st.size > MAX_READ_BYTES) {
            return { success: false, output: "", error: `File is ${st.size} bytes, over the ${MAX_READ_BYTES}-byte read cap: ${args.path}` };
          }
          const content = await fs.readFile(resolved, "utf8");
          return { success: true, output: content.length > MAX_READ_BYTES ? `${content.slice(0, MAX_READ_BYTES)}…[truncated]` : content };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 2. Filesystem: write_file
    this.register({
      id: "write_file",
      name: "write_file",
      displayName: "Write File",
      description: "Creates or updates a file inside the sandboxed workspace directory.",
      category: "filesystem",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path relative to workspace" },
          content: { type: "string", description: "Text content to write" }
        },
        required: ["path", "content"]
      },
      dangerLevel: "moderate",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        try {
          const resolved = await Guard.validatePath(args.path, await resolveToolRoot(ctx));
          // TOLS-02: FS mutations are abort-aware. The executor's Promise.race
          // can settle timeout/abort while the handler is still mid-write, so a
          // post-race call must refuse and in-flight ops must observe the signal.
          assertNotAborted(ctx, "write_file");
          if (ctx?.runId) {
            try {
              const { runsGate } = await import("../Runs/runs-gate.js");
              let existed = false;
              let prior: string | null = null;
              try { prior = await fs.readFile(resolved, "utf8"); existed = true; } catch { existed = false; }
              const inverse = runsGate.buildCompensationInverse({ existed, priorContent: prior, path: args.path });
              await runsGate.addCompensation(ctx.runId as string, { toolName: "write_file", targetPath: args.path, inverseOp: inverse });
            } catch (jerr: any) {
              // RUN-004: journaling is best-effort but must never fail silently —
              // a swallowed insert failure means undo is silently unavailable.
              console.warn(`[tools] compensation journal failed for ${args.path}:`, jerr?.message || jerr);
            }
          }
          await fs.mkdir(path.dirname(resolved), { recursive: true });
          // TOLS-02: pass the combined caller/timeout signal into the write so an
          // abort that lands mid-write rejects the op instead of landing late.
          await fs.writeFile(resolved, args.content, { encoding: "utf8", signal: ctx?.abortSignal });
          
          globalBroker?.emit("sandbox:updated", {
            sandboxId: ctx?.workspaceId || "default-sandbox",
            workspaceId: ctx?.workspaceId || "default",
            path: args.path,
            changeType: "modify",
            timestamp: new Date().toISOString()
          });

          return { success: true, output: `Successfully wrote file to ${args.path}` };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 2b. Filesystem: edit_file — precision search-and-replace (coding-runtime patches richer impl).
    this.register({
      id: "edit_file",
      name: "edit_file",
      displayName: "Edit File",
      description: "Performs a search-and-replace edit on an existing workspace file.",
      category: "filesystem",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path relative to workspace" },
          targetContent: { type: "string", description: "Exact string to replace" },
          replacementContent: { type: "string", description: "Replacement content" }
        },
        required: ["path", "targetContent", "replacementContent"]
      },
      dangerLevel: "moderate",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        try {
          const resolved = await Guard.validatePath(args.path, await resolveToolRoot(ctx));
          // TOLS-02: same abort contract as write_file.
          assertNotAborted(ctx, "edit_file");
          const original = await fs.readFile(resolved, "utf8");
          if (ctx?.runId) {
            try {
              const { runsGate } = await import("../Runs/runs-gate.js");
              const inverse = runsGate.buildCompensationInverse({ existed: true, priorContent: original, path: args.path });
              await runsGate.addCompensation(ctx.runId as string, { toolName: "edit_file", targetPath: args.path, inverseOp: inverse });
            } catch (jerr: any) {
              // RUN-004: same observability contract as write_file.
              console.warn(`[tools] compensation journal failed for ${args.path}:`, jerr?.message || jerr);
            }
          }
          if (!original.includes(String(args.targetContent))) {
            return { success: false, output: "", error: `Target content not found in ${args.path}` };
          }
          // Function replacement-string semantics: `$&`/`$1` in the replacement
          // must stay literal, else a target containing `$&` corrupts the edit.
          const updated = original.replace(String(args.targetContent), () => String(args.replacementContent));
          await fs.writeFile(resolved, updated, { encoding: "utf8", signal: ctx?.abortSignal });
          globalBroker?.emit("sandbox:updated", {
            sandboxId: ctx?.workspaceId || "default-sandbox",
            workspaceId: ctx?.workspaceId || "default",
            path: args.path,
            changeType: "modify",
            timestamp: new Date().toISOString(),
          });
          return { success: true, output: `Edited ${args.path}` };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 3. Filesystem: list_directory
    this.register({
      id: "list_directory",
      name: "list_directory",
      displayName: "List Directory",
      description: "Lists child files and directories under target path.",
      category: "filesystem",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path relative to workspace" }
        }
      },
      dangerLevel: "safe",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        try {
          const relPath = args?.path || ".";
          const resolved = await Guard.validatePath(relPath, await resolveToolRoot(ctx));
          const items = await fs.readdir(resolved, { withFileTypes: true });
          const mapped = items.map(item => ({
            name: item.name,
            isDirectory: item.isDirectory(),
            isFile: item.isFile()
          }));
          return { success: true, output: JSON.stringify(mapped) };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 4. Filesystem: delete_file
    this.register({
      id: "delete_file",
      name: "delete_file",
      displayName: "Delete File",
      description: "Deletes a file safely inside the workspace.",
      category: "filesystem",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to workspace" }
        },
        required: ["path"]
      },
      dangerLevel: "dangerous",
      authLevelRequired: 2,
      handler: async (args, ctx) => {
        try {
          const resolved = await Guard.validatePath(args.path, await resolveToolRoot(ctx));
          // TOLS-02: same abort contract as write_file (unlink has no signal option).
          assertNotAborted(ctx, "delete_file");
          if (ctx?.runId) {
            try {
              const { runsGate } = await import("../Runs/runs-gate.js");
              let prior: string | null = null;
              let existed = false;
              try { prior = await fs.readFile(resolved, "utf8"); existed = true; } catch { existed = false; }
              if (existed) {
                const inverse = runsGate.buildCompensationInverse({ existed: true, priorContent: prior, path: args.path });
                await runsGate.addCompensation(ctx.runId as string, { toolName: "delete_file", targetPath: args.path, inverseOp: inverse });
              }
            } catch (jerr: any) {
              // RUN-004: same observability contract as write_file.
              console.warn(`[tools] compensation journal failed for ${args.path}:`, jerr?.message || jerr);
            }
          }
          await fs.unlink(resolved);


          globalBroker?.emit("sandbox:updated", {
            sandboxId: ctx?.workspaceId || "default-sandbox",
            workspaceId: ctx?.workspaceId || "default",
            path: args.path,
            changeType: "delete",
            timestamp: new Date().toISOString()
          });

          return { success: true, output: `Successfully deleted file ${args.path}` };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 5. Terminal: execute_bash
    this.register({
      id: "execute_bash",
      name: "execute_bash",
      displayName: "Execute Command",
      description: "Executes a shell command inside the workspace directory.",
      category: "terminal",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command line to execute" }
        },
        required: ["command"]
      },
      dangerLevel: "dangerous",
      authLevelRequired: 1,
      // TOLS-01: plumb the intended 300s to the executor race (was default
      // 30s despite the handler passing 300000 to execHardened).
      timeoutMs: 300000,
      handler: async (args, ctx) => {
        Guard.validateCommand(args.command);
        const cwd = await resolveToolRoot(ctx);
        // CRITICAL-2: whitelisted safe bases take path args — jail them too.
        await Guard.validateCommandPaths(args.command, cwd);
        return await execHardened({
          command: args.command,
          cwd,
          signal: ctx?.abortSignal,
          timeoutMs: 300000,
        });
      }
    });

    // 6. Terminal: execute_safe
    this.register({
      id: "execute_safe",
      name: "execute_safe",
      displayName: "Execute Safe Command",
      description: "Executes a whitelisted shell command in the workspace directory (e.g. git status, cat notes.md).",
      category: "terminal",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Safe command to execute" }
        },
        required: ["command"]
      },
      dangerLevel: "moderate",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        if (!Guard.isCommandWhitelisted(args.command)) {
          return { success: false, output: "", error: `Command '${args.command}' is not in the safe whitelist.` };
        }
        const cwd = await resolveToolRoot(ctx);
        // CRITICAL-2: whitelisted safe bases take path args — jail them too.
        await Guard.validateCommandPaths(args.command, cwd);
        return await execHardened({
          command: args.command,
          cwd,
          signal: ctx?.abortSignal,
          timeoutMs: 300000,
        });
      }
    });

    // 7. Search: web_search — real fan-out via searchProviderGate (brave/tavily/serper).
    this.register({
      id: "web_search",
      name: "web_search",
      displayName: "Web Search",
      description: "Searches the web via configured providers (brave/tavily/serper).",
      category: "search",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search terms" }
        },
        required: ["query"]
      },
      dangerLevel: "safe",
      authLevelRequired: 3,
      handler: async (args) => {
        try {
          const { searchProviderGate } = await import("../SearchProviders/search-provider-gate.js");
          const query = String(args?.query ?? "").trim();
          if (!query) throw new Error("query is required.");
          const results = await searchProviderGate.search(query, { limit: 8 });
          return { success: true, output: JSON.stringify(results) };
        } catch (err: unknown) {
          return { success: false, output: "", error: err instanceof Error ? err.message : String(err) };
        }
      }
    });

    // 8. Database: query_database — TOOL-1 honest: real read-only SQL over pooled
    // postgres with statement_timeout 5s, allowlist, row cap 100. Removal disposition
    // is the flag-gated unregister (see isQueryDatabaseEnabled above).
    if (isQueryDatabaseEnabled()) {
      this.register({
        id: "query_database",
        name: "query_database",
        displayName: "Query Database",
        description:
          "Runs read-only SQL queries against the local database (statement_timeout 5s, allowlist: agents, channels, messages, channel_index, token_usage_log; row cap 100). Honest — no canned data.",
        category: "database",
        sourceType: "native",
        effectClass: "read",
        parameters: {
          type: "object",
          properties: {
            sql: { type: "string", description: "SQL Query — SELECT/WITH only; mutating keywords blocked; only allowlisted tables; capped to 100 rows." },
          },
          required: ["sql"],
        },
        dangerLevel: "moderate",
        authLevelRequired: 1,
        handler: async (args, ctx) => {
          const rawInput = String(args?.sql ?? "").trim();
          try {
            if (!rawInput) throw new Error("SQL is required.");
            // Reject SQL comments before anything else (-- or /*)
            if (/--|\/\*/.test(rawInput)) {
              throw new Error("SQL comments (-- and /* */) are not allowed in read-only queries.");
            }
            // Only SELECT allowed (WITH CTEs rejected explicitly)
            if (/^\s*with\b/i.test(rawInput)) {
              throw new Error("Only SELECT queries are allowed — WITH CTEs are not allowed.");
            }
            if (!/^\s*select\b/i.test(rawInput)) {
              throw new Error("Only SELECT queries are allowed — mutation blocked.");
            }
            const masked = maskSingleQuotedStrings(rawInput);
            if (/\bwith\b/i.test(masked)) {
              throw new Error("Only SELECT queries are allowed — WITH CTEs are not allowed.");
            }
            // Mutation blocklist (word-boundary, case-insensitive)
            if (QUERY_BLOCKED_RE.test(rawInput)) {
              throw new Error("Mutation blocked: read-only queries only.");
            }
            // File/DB-link/exfiltration function blocklist
            if (QUERY_FUNC_BLOCKED_RE.test(rawInput)) {
              throw new Error("Blocked function: file read/export, DB-link, and config-exfil primitives are not allowed in read-only queries.");
            }
            // Block multiple statements (semicolon followed by content)
            if (hasMultipleStatements(masked)) {
              throw new Error("Multiple statements not allowed.");
            }
            // Allowlist check — every FROM/JOIN target must be in allowed set.
            const targets = extractTableNames(stripTrailingSemicolons(masked));
            if (targets.length === 0) {
              throw new Error("SELECT requires at least one allowlisted table (bare SELECT blocked).");
            }
            // Build capped query: outer LIMIT 100 guarantees row cap regardless
            // of inner LIMIT; statement_timeout is enforced via SET LOCAL.
            const inner = stripTrailingSemicolons(rawInput);
            const capped = `SELECT * FROM (${inner}) AS __honest_q LIMIT 100`;
            // Resolve workspace-scoped DB when ctx?.workspaceId is set instead of
            // routing every tenant through the global pool.
            const wsId = ctx?.workspaceId;
            let sqlClient: { begin?: (...args: any[]) => Promise<unknown> } | null = null;
            let drizzleDb: { transaction?: (fn: (tx: any) => Promise<unknown>) => Promise<unknown> } | null = null;
            if (wsId) {
              let noDb = false;
              try {
                const { getWorkspaceDb } = await import("../Workspace/workspace-gate.js");
                const resolved = await getWorkspaceDb(wsId);
                if (resolved?.db) {
                  const client = (resolved.db as unknown as { $client?: unknown }).$client;
                  if (client && typeof (client as { begin?: unknown }).begin === "function") {
                    sqlClient = client as { begin: (...args: any[]) => Promise<unknown> };
                  } else {
                    drizzleDb = resolved.db as unknown as { transaction: (fn: (tx: any) => Promise<unknown>) => Promise<unknown> };
                  }
                }
              } catch (err: unknown) {
                const code = (err as { code?: unknown })?.code;
                if (code !== "NO_DATABASE") throw err;
                noDb = true;
                if (wsId !== "default") throw err;
                const { getWorkspaceRecord } = await import("../Workspace/workspace-gate.js").catch(() => ({ getWorkspaceRecord: null }));
                const rec = getWorkspaceRecord ? await getWorkspaceRecord(wsId).catch(() => null) : null;
                if (rec) throw err;
              }
              if (noDb && !sqlClient && !drizzleDb) {
                const { getSqlClient } = await import("../shared/config/database.js");
                sqlClient = getSqlClient();
              }
            } else {
              const { getSqlClient } = await import("../shared/config/database.js");
              sqlClient = getSqlClient();
            }

            let rows: unknown[];
            try {
              if (sqlClient?.begin) {
                const runBegin = async (tx: unknown): Promise<unknown[]> => {
                  const unsafe = (tx as { unsafe: (q: string) => Promise<unknown> }).unsafe;
                  await unsafe("SET TRANSACTION READ ONLY");
                  await unsafe("SET LOCAL statement_timeout = '5s'");
                  const result = await unsafe(capped);
                  return result as unknown[];
                };
                rows = (await (sqlClient.begin.length >= 2
                  ? sqlClient.begin("READ ONLY", runBegin)
                  : sqlClient.begin(runBegin))) as unknown[];
              } else if (drizzleDb?.transaction) {
                rows = (await drizzleDb.transaction(async (tx: { execute: (q: unknown) => Promise<unknown> }) => {
                  await tx.execute(sql.raw("SET TRANSACTION READ ONLY"));
                  await tx.execute(sql.raw("SET LOCAL statement_timeout = '5s'"));
                  const result = await tx.execute(sql.raw(capped));
                  return result as unknown[];
                })) as unknown[];
              } else {
                throw new Error("Workspace database handle does not support read-only transactions.");
              }
            } catch (e: unknown) {
              const msg = e instanceof Error ? e.message : String(e);
              // Postgres statement_timeout shows as "canceling statement due to statement timeout"
              if (/statement timeout/i.test(msg) || /57014/.test(msg)) {
                throw new Error("Query timed out after 5s (statement_timeout).");
              }
              throw e;
            }
            const arr = Array.isArray(rows) ? rows : [];
            // ponytail: no indent + server-side truncate (row cap 100 already SQL-side)
            const json = JSON.stringify(arr);
            return { success: true, output: json.length > 20000 ? `${json.slice(0, 20000)}…[truncated ${json.length - 20000} chars]` : json };
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            return { success: false, output: "", error: message };
          }
        },
      });
    } else {
      console.warn("[tools] query_database disabled via QUERY_DATABASE_ENABLED=false — tool not registered (honest unregister fallback).");
    }

    // 9. Scheduling: system_scheduler — TOOL-1 honest: BullMQ delayed/repeatable
    // jobs firing real mentions/events via EventBroker (reuse maintenanceWorker
    // pattern). Supports one-shot delaySeconds and repeatable cron. Rollback
    // disposition is flag-gated unregister.
    if (isSchedulerEnabled()) {
      this.register({
        id: "system_scheduler",
        name: "system_scheduler",
        displayName: "System Scheduler",
        description:
          "Schedules a background task: one-shot delayed (delaySeconds) or repeatable (cron). Fires a real system message/event into the target channel via EventBroker (BullMQ in bullmq mode, honest timer+emit in inline mode).",
        category: "system",
        sourceType: "native",
        effectClass: "side-effect",
        parameters: {
          type: "object",
          properties: {
            delaySeconds: { type: "number", description: "Seconds to delay before firing (one-shot). Ignored when cron is provided; fractional seconds allowed." },
            taskDescription: { type: "string", description: "Short description of the scheduled task - also the wake text when no message is given" },
            channelId: { type: "string", description: "Target channel ID (defaults to invocation channel or 'general')" },
            cron: { type: "string", description: "Optional cron expression for repeatable schedule (e.g. '*/5 * * * *'). When provided, creates a repeatable BullMQ job instead of a one-shot delay." },
            message: { type: "string", description: "The message that will wake you up, in your own words - what you want to find out or do when it fires. Defaults to taskDescription. It is delivered under your own sender id." },
            targetAgentId: { type: "string", description: "Optional target agent to wake. When set, the schedule starts a run for this agent with the scheduled message as input." },
            workspaceId: { type: "string", description: "Workspace ID override (defaults to invocation workspace or 'default')" },
          },
          required: ["taskDescription"],
        },
        dangerLevel: "safe",
        authLevelRequired: 2,
        handler: async (args, ctx) => {
          try {
            const task = String(args?.taskDescription ?? "").trim();
            if (!task) throw new Error("taskDescription is required.");
            const channelId = String(args?.channelId ?? ctx?.channelId ?? "general").trim() || "general";
            const workspaceId = String(args?.workspaceId ?? ctx?.workspaceId ?? "default").trim() || "default";
            const message = args?.message != null ? String(args.message) : undefined;
            const cronRaw = args?.cron != null ? String(args.cron).trim() : "";
            const delayRaw = args?.delaySeconds;
            const id = `sched-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

            // A1 · persist BEFORE arming. An armed schedule that dies with the
            // process must still be known to the next boot, so the row is
            // written first; a schedule we cannot persist is not armed at all
            // (the caller sees the error instead of a schedule that silently
            // disappears on restart).
            const delaySeconds = delayRaw != null ? Number(delayRaw) : 0;
            // The cron path ignores delaySeconds, so it is validated (and the
            // row's nextRun computed) only for one-shots.
            if (!cronRaw && (!Number.isFinite(delaySeconds) || delaySeconds < 0)) {
              throw new Error("delaySeconds must be a non-negative number.");
            }
            // Cron shape is validated before the row is written: a rejected
            // expression must not leave an active, never-armed schedule behind.
            if (cronRaw) {
              const looksLikeCron = /^[\d*\/,\-\s]+$/.test(cronRaw) || /^@/.test(cronRaw);
              if (!looksLikeCron) throw new Error(`Invalid cron expression: "${cronRaw}".`);
            }
            const { queueGate } = await import("../Queue/queue-gate.js");
            const isBullMq = queueGate.mode() === "bullmq";
            // Inline cron understands "*/N * * * *" (N 1..60) and "M */H * * *"
            // (minute M, every H hours, H 1..24). Reject it BEFORE the row is
            // written: a persisted row that can never be armed is a silent-loss
            // schedule. BullMQ accepts what BullMQ accepts.
            const INLINE_CRON_RE = /^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/;
            const INLINE_HOURLY_RE = /^(\d{1,2})\s+\*\/(\d{1,2})\s+\*\s+\*\s+\*$/;
            const inlineCron = cronRaw.match(INLINE_CRON_RE);
            const inlineHourly = cronRaw.match(INLINE_HOURLY_RE);
            const inlineStep = inlineCron ? Number(inlineCron[1]) : 0;
            const inlineMinute = inlineHourly ? Number(inlineHourly[1]) : -1;
            const inlineHours = inlineHourly ? Number(inlineHourly[2]) : 0;
            const inlineHourlyOk =
              inlineMinute >= 0 && inlineMinute <= 59 && inlineHours >= 1 && inlineHours <= 24;
            if (
              cronRaw &&
              !isBullMq &&
              (!inlineCron || inlineStep < 1 || inlineStep > 60) &&
              !inlineHourlyOk
            ) {
              throw new Error(
                `Unsupported cron for inline mode (use "*/N * * * *" with N 1-60, or "M */H * * *" with H 1-24, or bullmq mode): "${cronRaw}".`,
              );
            }

            const row = await queueGate.saveSchedule({
              id,
              channelId,
              workspaceId,
              task,
              message: message ?? null,
              targetAgentId: args?.targetAgentId ? String(args.targetAgentId) : null,
              // The wake message is the caller's own words: an agent that
              // schedules its next wake is the author of the message it will
              // receive back.
              authorAgentId: ctx?.agentId ? String(ctx.agentId) : null,
              cron: cronRaw || null,
              delaySeconds: cronRaw ? null : delaySeconds,
            });

            // A persisted row that was never booked or armed cannot fire (boot
            // re-arm is a no-op in bullmq mode; inline arming threw), so any
            // post-save failure must deactivate it. Pre-save failures never
            // reach here.
            const compensateUnarmedSchedule = async (): Promise<void> => {
              try {
                await queueGate.deactivateSchedule(row.id, row.workspaceId);
              } catch (cleanupErr) {
                console.warn(`[tools] failed to deactivate unbooked schedule ${row.id}`, cleanupErr);
              }
            };

            // Cron path — repeatable BullMQ job in bullmq mode, Queue-owned
            // inline timer otherwise (Queue recalibrates it on boot).
            if (cronRaw) {
              if (isBullMq) {
                try {
                  const q = queueGate.getSchedulerQueue();
                  if (!q) throw new Error("Scheduler queue unavailable (bullmq mode but no connection).");
                  await queueGate.startSchedulerWorker();
                  await q.upsertJobScheduler(
                    id,
                    { pattern: cronRaw },
                    {
                      name: "scheduled:cron",
                      data: {
                        id,
                        channelId,
                        task,
                        message,
                        workspaceId,
                        targetAgentId: args?.targetAgentId ? String(args.targetAgentId) : undefined,
                        cron: cronRaw,
                        createdAt: new Date().toISOString(),
                      },
                      opts: {
                        removeOnComplete: { age: 3600 },
                        removeOnFail: { age: 3600 },
                      },
                    },
                  );
                } catch (err) {
                  await compensateUnarmedSchedule();
                  throw err;
                }
                return { success: true, output: `Scheduled repeatable task "${task}" with cron "${cronRaw}" on channel ${channelId}. ID: ${id}` };
              }
              try {
                await queueGate.armSchedule(row);
              } catch (err) {
                await compensateUnarmedSchedule();
                throw err;
              }
              const cadence = inlineCron
                ? `every ${inlineStep} min`
                : `every ${inlineHours} h at minute ${inlineMinute}`;
              return { success: true, output: `Scheduled repeatable task "${task}" with cron "${cronRaw}" (inline, ${cadence}) on channel ${channelId}. ID: ${id}` };
            }

            // One-shot delayed path (delaySeconds validated above)
            // Clamp: setTimeout overflows past 2^31-1 ms (~24.8d) and fires in 1ms.
            const delayMs = Math.min(Math.max(0, Math.round(delaySeconds * 1000)), 2_147_483_647);

            if (isBullMq) {
              let job: { id?: unknown };
              try {
                const q = queueGate.getSchedulerQueue();
                if (!q) throw new Error("Scheduler queue unavailable (bullmq mode but no connection).");
                await queueGate.startSchedulerWorker();
                job = await q.add(
                  "scheduled:trigger",
                  {
                    id,
                    channelId,
                    task,
                    message,
                    workspaceId,
                    targetAgentId: args?.targetAgentId ? String(args.targetAgentId) : undefined,
                    createdAt: new Date().toISOString(),
                  },
                  {
                    delay: delayMs,
                    jobId: id,
                    removeOnComplete: { age: 3600 },
                    removeOnFail: { age: 3600 },
                  },
                );
              } catch (err) {
                await compensateUnarmedSchedule();
                throw err;
              }
              return { success: true, output: `Scheduled task "${task}" in ${delaySeconds}s on channel ${channelId}. Job ${String(job.id)} ID: ${id}` };
            }

            // Inline: the Queue domain owns the timer and the persisted nextRun.
            try {
              await queueGate.armSchedule(row);
            } catch (err) {
              await compensateUnarmedSchedule();
              throw err;
            }
            return { success: true, output: `Scheduled task "${task}" in ${delaySeconds}s on channel ${channelId}. ID: ${id}` };
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return { success: false, output: "", error: msg };
          }
        },
      });
    } else {
      console.warn("[tools] system_scheduler disabled via SYSTEM_SCHEDULER_ENABLED=false — tool not registered (honest unregister fallback).");
    }

    // 11. Omniscient Search: search_all_channels
    this.register({
      id: "search_all_channels",
      name: "search_all_channels",
      displayName: "Search All Channels",
      description: "Queries the central knowledge index across all compiled workspace sectors. (Restricted to Level 0 / Omniscient agents).",
      category: "search",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query string" }
        },
        required: ["query"]
      },
      dangerLevel: "safe",
      authLevelRequired: 0,
      handler: async (args) => {
        try {
          const db = getDb();
          const { channelIndex } = await import("../db/schema.js");
          // ponytail: explicit columns + truncate topicSummary blob for report
          const indices = await db.select({
            channelId: channelIndex.channelId, channelPath: channelIndex.channelPath,
            topicSummary: sql<string>`substring(${channelIndex.topicSummary} from 1 for 500)`,
            lastIndexedAt: channelIndex.lastIndexedAt, status: channelIndex.status, lastError: channelIndex.lastError,
          }).from(channelIndex).limit(500);
          const query = (args.query || "").toLowerCase();
          
          const matching = indices.filter(idx => 
            idx.topicSummary.toLowerCase().includes(query) || 
            idx.channelPath.toLowerCase().includes(query)
          );

          if (matching.length === 0) {
            return {
              success: true,
              output: `🔍 Search query "${args.query}" produced 0 matching sectors.`
            };
          }

          let report = `🔍 Search query "${args.query}" produced ${matching.length} matching sectors:\n\n`;
          matching.forEach(idx => {
            const degraded = (idx as { status?: string }).status === "degraded";
            report += `### 📁 Sector: \`${idx.channelPath}\`${degraded ? " ⚠️ [DEGRADED — summary stale/unavailable]" : ""} \n`;
            if (degraded) report += `* **Last error**: ${(idx as { lastError?: string | null }).lastError ?? "unknown"}\n`;
            report += `* **Last indexed**: ${new Date(idx.lastIndexedAt).toLocaleTimeString()}\n`;
            report += `* **Summary**: ${String(idx.topicSummary).substring(0, 500)}\n\n`;
          });

          return { success: true, output: report };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 12. Memory: open_memory
    this.register({
      id: "open_memory",
      name: "open_memory",
      displayName: "Open Memory",
      description:
        "Open a memory note to read its full content (Observed, Interpreted, Felt Sense, Detailed). " +
        "Use this when a memory preview indicates something relevant you need to read in detail. " +
        "Pass the note_id shown in your memory previews.",
      category: "memory",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          note_id: { type: "string", description: "The note_id from the memory previews." },
          agent_id: { type: "string", description: "Your agent ID (optional, defaults to executing agent)." }
        },
        required: ["note_id"]
      },
      dangerLevel: "safe",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        try {
          const { readMemoryNote } = await import("../Memories/memories-gate.js");
          // Isolation (§30): an agent may only open its OWN memory notes. A
          // caller-supplied agent_id for a DIFFERENT agent would read another
          // agent's vault (readMemoryNote scopes by agentId + noteId), so a
          // mismatched override is ignored and the executing agent wins.
          const agentId =
            ctx?.agentId ||
            (typeof args.agent_id === "string" && args.agent_id.trim() ? args.agent_id.trim() : null);
          if (!agentId) {
            return { success: false, output: "", error: "agentId required (via execution context)." };
          }
          const result = await readMemoryNote(agentId, args.note_id, { updateAccess: true }, { workspaceId: ctx?.workspaceId });

          if (!result.ok) {
            return { success: false, output: "", error: result.error.message };
          }

          const note = result.value;
          const sections: string[] = [];

          if (note.observed)        sections.push(`**Observed:**\n${note.observed}`);
          if (note.interpreted)     sections.push(`**Interpreted:**\n${note.interpreted}`);
          if (note.feltSense)       sections.push(`**Felt Sense:**\n${note.feltSense}`);
          if (note.futureRelevance) sections.push(`**Future Relevance:**\n${note.futureRelevance}`);
          if (note.uncertainty)     sections.push(`**Uncertainty:**\n${note.uncertainty}`);
          if (note.detailed)        sections.push(`**Detailed:**\n${note.detailed}`);

          const body = sections.length > 0 ? sections.join("\n\n") : "(No body content written yet.)";
          const hasTension = note.contradictionFlags.length > 0
            ? `\n⚠️ Contradiction flags: ${note.contradictionFlags.join(", ")}`
            : "";

          const output =
            `[Memory Opened: ${note.id}]\n` +
            `Type: ${note.noteType} | Confidence: ${note.confidence} | Importance: ${note.importanceScore.toFixed(2)}\n` +
            `Timestamp: ${note.noteTimestamp.toISOString()}${hasTension}\n\n` +
            `**Hook:** ${note.hook}\n` +
            `**Brief:** ${note.brief}\n\n` +
            body;

          return { success: true, output };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 13. Memory: discard_memory_from_context
    this.register({
      id: "discard_memory_from_context",
      name: "discard_memory_from_context",
      displayName: "Discard Memory From Context",
      description: "Remove an already-opened memory note from your active context to free space.",
      category: "memory",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          note_id: { type: "string", description: "The note_id of the memory to discard." },
          reason: { type: "string", description: "Brief reason why this memory is not relevant right now." }
        },
        required: ["note_id"]
      },
      dangerLevel: "safe",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        try {
          const { memoriesGate } = await import("../Memories/memories-gate.js");
          const agentId = ctx?.agentId;
          if (!agentId) {
            return { success: false, output: "", error: "agentId required (via execution context)." };
          }
          if (!args.note_id) {
            return { success: false, output: "", error: "note_id is required." };
          }
          const result = await memoriesGate.discardFromContext(
            agentId,
            ctx?.channelId ?? "",
            args.note_id,
            args.reason ?? "not specified",
            { workspaceId: ctx?.workspaceId }
          );
          return {
            success: true,
            output:
              `Memory ${args.note_id} discarded from active context. Reason: ${args.reason ?? "not specified"}. Memory remains in vault.` +
              (result.inVault ? "" : " (Note not found in vault; session discard still recorded.)")
          };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 14. Context: lock_in — focus to self-only (agent-context only)
    this.register({
      id: "lock_in",
      name: "lock_in",
      displayName: "Lock In (Isolated Context)",
      description: "Focus your context to isolated SELF-only view: hide other agents' chatter. Use when you need deep solo focus. Call lock_out to restore full roster visibility. Agent-context only.",
      category: "context",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          channel_id: { type: "string", description: "Channel ID to lock (optional, defaults to current channel)." },
          reason: { type: "string", description: "Brief reason for locking in (optional)." }
        },
        required: []
      },
      dangerLevel: "safe",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        try {
          const { agentLockStore } = await import("../shared/core/agent-lock-store.js");
          const agentId = ctx?.agentId;
          const channelId = args.channel_id || ctx?.channelId;
          if (!agentId || !channelId) {
            return { success: false, output: "", error: "agentId and channelId required (via context or channel_id)." };
          }
          const already = await agentLockStore.isLockedIn(agentId, channelId);
          if (already) {
            return { success: true, output: `🔒 Already locked in — channel ${channelId} is in isolated SELF-only view. Use lock_out to restore.` };
          }
          // Durable + workspace-scoped (§12/§30): the lock lands in the
          // owning workspace's locks/<workspaceId>.json, so it survives a
          // restart and applies in the bullmq worker process too.
          await agentLockStore.lockIn(agentId, channelId);
          return { success: true, output: `🔒 Locked in: channel ${channelId} is now isolated to your own messages + direct human inputs that mention you. Other agents' chatter hidden. Call lock_out to restore full roster visibility.` };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 15. Context: lock_out — restore full context
    this.register({
      id: "lock_out",
      name: "lock_out",
      displayName: "Lock Out (Restore Context)",
      description: "Restore full multi-agent context after lock_in: show full roster and all visible history again. Agent-context only.",
      category: "context",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          channel_id: { type: "string", description: "Channel ID to unlock (optional, defaults to current channel)." }
        },
        required: []
      },
      dangerLevel: "safe",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        try {
          const { agentLockStore } = await import("../shared/core/agent-lock-store.js");
          const agentId = ctx?.agentId;
          const channelId = args.channel_id || ctx?.channelId;
          if (!agentId || !channelId) {
            return { success: false, output: "", error: "agentId and channelId required (via context or channel_id)." };
          }
          const wasLocked = await agentLockStore.isLockedIn(agentId, channelId);
          if (!wasLocked) {
            return { success: true, output: `🔓 Already in open context — channel ${channelId} shows full roster. No lock to release.` };
          }
          await agentLockStore.lockOut(agentId, channelId);
          return { success: true, output: `🔓 Locked out: channel ${channelId} restored to full multi-agent roster visibility (history tags: [From @...]).` };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 16. Memory: remember
    this.register({
      id: "remember",
      name: "remember",
      displayName: "Remember",
      description: "Write a new permanent memory note to your memory vault.",
      category: "memory",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          agent_id: { type: "string", description: "Your agent ID (optional, defaults to current agent)." },
          channel_id: { type: "string", description: "The channel ID where this memory originates (optional)." },
          hook: { type: "string", description: "One sentence: the core fact or insight." },
          brief: { type: "string", description: "2-3 sentences expanding the hook." },
          observed: { type: "string", description: "What actually happened." },
          interpreted: { type: "string", description: "What you infer or conclude." },
          future_relevance: { type: "string", description: "Why this matters for future tasks." },
          note_type: { type: "string", enum: ["episodic", "semantic", "reflection", "journal", "tool_result", "correspondence", "tension"] },
          importance_score: { type: "number", minimum: 0, maximum: 1 },
          source_type: { type: "string", enum: ["direct_experience", "self_reflection", "tool_result", "channel_observation", "entity_testimony"] }
        },
        required: ["hook", "brief", "note_type"]
      },
      dangerLevel: "safe",
      authLevelRequired: 3,
      handler: async (args, ctx) => {
        try {
          const { createMemoryNote } = await import("../Memories/memories-gate.js");
          // Isolation (§30): the note is attributed to the EXECUTING agent. A
          // caller-supplied agent_id for a different agent would let one agent
          // write into another agent's vault, so the context identity wins.
          const agentId = ctx?.agentId || args.agent_id;

          if (!agentId) return { success: false, output: "", error: "agent_id is required." };

          const hook = args.hook?.trim() || (args.brief?.trim() ? args.brief.trim().split(/[.!?]\s+/)[0] : "");
          const brief = args.brief?.trim() || hook;

          if (!hook) return { success: false, output: "", error: "hook is required." };
          if (!brief) return { success: false, output: "", error: "brief is required." };

          const result = await createMemoryNote({
            agentId,
            channelId: args.channel_id ?? ctx?.channelId,
            noteType: args.note_type ?? "episodic",
            importanceScore: args.importance_score != null ? Number(args.importance_score) : 0.5,
            sourceType: args.source_type ?? "direct_experience",
            hook,
            brief,
            observed: args.observed ?? "",
            interpreted: args.interpreted ?? "",
            futureRelevance: args.future_relevance ?? "",
          }, { workspaceId: ctx?.workspaceId });

          if (!result.ok) {
            return { success: false, output: "", error: result.error.message };
          }

          return {
            success: true,
            output: `✅ Memory written to vault. ID: ${result.value.id}`
          };
        } catch (err: any) {
          return { success: false, output: "", error: err.message || String(err) };
        }
      }
    });

    // 16. Tooling: open_detail — §21 lazy capability expansion.
    //
    // The agent is told about capabilities as one-line summaries
    // (visible_capabilities on the packet). This tool turns ONE of them into the
    // full argument schemas on demand, which is what keeps the context economy
    // from paying for every tool up front.
    //
    // Scope: expansion is agent-scoped through the capability service, so an
    // agent cannot expand a capability it was never offered. The returned
    // schemas describe tools the agent is ALREADY authorized for — expansion
    // discloses shape, never grants access (authorization still happens in
    // ToolExecutor on every call).
    this.register({
      id: "open_detail",
      name: "open_detail",
      displayName: "Open Capability Detail",
      description:
        "Expand one capability into the full schemas of the tools that realize it. " +
        "Use this when a capability listed in your context looks relevant and you need " +
        "its exact arguments before calling it. Pass capability_id (e.g. \"sandbox.exec\"). " +
        "Call with no capability_id to list the capabilities available to you.",
      category: "context",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          capability_id: {
            type: "string",
            description: "Capability id to expand, e.g. \"sandbox.exec\" or \"memory.find\". Omit to list available capabilities.",
          },
        },
        required: [],
      },
      dangerLevel: "safe",
      authLevelRequired: 3, // explicit: discovery/expansion is universal (was fail-open via undefined)
      handler: async (args, ctx) => {
        try {
          const { capabilitiesGate } = await import("../Capabilities/capabilities-gate.js");
          const agentId = ctx?.agentId;
          if (!agentId) {
            return { success: false, output: "", error: "open_detail requires an agent context." };
          }
          const capabilityId = typeof args?.capability_id === "string" ? args.capability_id.trim() : "";
          const toolId = typeof args?.tool_id === "string" ? args.tool_id.trim() : "";

          // Escape hatch: expand a SINGLE tool by id. Without this, a tool that no
          // capability descriptor names would become unreachable once the packet
          // defers non-reflex tools — the deferral would hide it with no way back.
          if (!capabilityId && toolId) {
            if (ctx?.stateless === true && (toolId === "remember" || toolId === "discard_memory_from_context")) {
              return { success: false, output: "", error: `Stateless worker: tool "${toolId}" is not available.` };
            }
            const t = toolRegistry.get(toolId);
            if (!t) {
              return { success: false, output: "", error: `No tool with id "${toolId}".` };
            }
            const requiredAuthLevel = t.authLevelRequired ?? 0;
            if (typeof ctx?.authorityLevel === "number" && ctx.authorityLevel > requiredAuthLevel) {
              const { agentGate } = await import("../Agents/agent-gate.js");
              const caller = await agentGate.getById(agentId, undefined, ctx?.workspaceId).catch(() => null);
              if (!caller?.isOmniscient) {
                return { success: false, output: "", error: `Tool "${toolId}" requires Level ${requiredAuthLevel} authority.` };
              }
            }
            const { skillsGate: skills } = await import("../Skills/skills-gate.js");
            let authorized: string[] = [];
            try {
              authorized = await skills.getResolvedToolsForAgent(agentId, ctx?.workspaceId);
            } catch {
              authorized = [];
            }
            if (!authorized.includes(toolId)) {
              return { success: false, output: "", error: `Tool "${toolId}" is not authorized for you.` };
            }
            const schema = { name: t.name, description: t.description, inputSchema: t.parameters as unknown as Record<string, unknown> };
            let addedSingle = 0;
            try {
              const { recordToolExpansion } = await import("../shared/core/tool-expansion-registry.js");
              addedSingle = recordToolExpansion(ctx?.runId ?? null, `tool:${toolId}`, [schema]);
            } catch {}
            return {
              success: true,
              output: JSON.stringify({ tool: t.name, schema, callable_now: true, newly_added: addedSingle > 0 }, null, 2),
            };
          }

          if (!capabilityId) {
            // Canon: the manifest overlay is per workspace, so discovery must be
            // scoped to the caller's workspace or it reads another workspace's
            // vocabulary (and a disabled capability could reappear).
            const visible = await capabilitiesGate.visibleFor(agentId, ctx?.workspaceId ?? null);
            if (visible.length === 0) {
              return { success: true, output: "No capabilities are available to you in this context." };
            }
            const byDomain = new Map<string, string[]>();
            for (const c of visible) {
              const list = byDomain.get(c.domain) ?? [];
              list.push(`${c.id} \u2014 ${c.summary}`);
              byDomain.set(c.domain, list);
            }
            const lines: string[] = ["Available capabilities (expand one with open_detail):"];
            for (const [domain, entries] of byDomain) {
              lines.push(`\n[${domain}]`);
              for (const e of entries) lines.push(`- ${e}`);
            }
            return { success: true, output: lines.join("\n") };
          }

          const expanded = await capabilitiesGate.expand(agentId, capabilityId, ctx?.workspaceId ?? null);
          if (!expanded) {
            return {
              success: false,
              output: "",
              error: `Capability \"${capabilityId}\" is not available to you. Call open_detail with no capability_id to list what is.`,
            };
          }
          // §21 lazy expansion: register the disclosed schemas for this RUN so
          // the next model call can actually invoke them. Discovery + disclosure
          // alone would still leave the tools uncallable, because native function
          // calling only accepts schemas present in the request. This does NOT
          // grant access — ToolExecutor re-authorizes every call.
          let newlyCallable = 0;
          try {
            const { recordToolExpansion } = await import("../shared/core/tool-expansion-registry.js");
            newlyCallable = recordToolExpansion(ctx?.runId ?? null, expanded.id, expanded.toolSchemas);
          } catch {
            // Registry unavailable: still return the schemas so the agent can
            // reason about them, even though they are not yet callable.
          }
          return {
            success: true,
            output: JSON.stringify(
              {
                capability: expanded.id,
                domain: expanded.domain,
                summary: expanded.summary,
                tools: expanded.toolSchemas,
                callable_now: newlyCallable > 0 || expanded.toolSchemas.length > 0,
              },
              null,
              2,
            ),
          };
        } catch (err: any) {
          return { success: false, output: "", error: err?.message || String(err) };
        }
      },
    });

    // 17. Skills: load_skill — §20 lazy skill expansion.
    //
    // Discovery advertises installed Markdown skills as one-line entries; this
    // tool pulls ONE skill’s full body into the working context on demand. That
    // split is the whole point of §20 ("discoverable and expanded on demand
    // rather than fully injected into every context").
    this.register({
      id: "load_skill",
      name: "load_skill",
      displayName: "Load Skill",
      description:
        "Expand an installed skill into your working context. Skills are listed by name and id " +
        "in your context but their contents are NOT loaded until you ask. Pass skill_id to load " +
        "one, or pass several comma-separated ids to compose them into a single workflow (§20 " +
        "skills are composable). Call with no skill_id to list what is installed.",
      category: "context",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          skill_id: {
            type: "string",
            description: "Skill id to expand. Comma-separate several ids to compose them in order. Omit to list installed skills.",
          },
        },
        required: [],
      },
      dangerLevel: "safe",
      authLevelRequired: 3, // explicit: skill expansion is universal (was fail-open via undefined)
      handler: async (args, ctx) => {
        try {
          const { skillsGate } = await import("../Skills/skills-gate.js");
          const raw = typeof args?.skill_id === "string" ? args.skill_id.trim() : "";
          // Canon: skills live inside the owning workspace folder, so discovery
          // and expansion are scoped to the caller's workspace.
          const workspaceId = ctx?.workspaceId ?? null;

          if (!raw) {
            const summaries = await skillsGate.listMarkdownSummaries({ workspaceId });
            if (summaries.length === 0) {
              return { success: true, output: "No Markdown skills are installed in this workspace." };
            }
            const lines = ["Installed skills (expand one with load_skill):"];
            for (const s of summaries) {
              lines.push(`- ${s.id} (${s.category}): ${s.name} \u2014 ${s.description}`);
            }
            return { success: true, output: lines.join("\n") };
          }

          const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
          if (ids.length === 1) {
            const skill = await skillsGate.getMarkdownSkill(ids[0], workspaceId);
            if (!skill) {
              return { success: false, output: "", error: `No enabled skill with id "${ids[0]}". Call load_skill with no skill_id to list what is installed.` };
            }
            return { success: true, output: `# Skill: ${skill.name} (${skill.category})\n\n${skill.body}` };
          }

          const composed = await skillsGate.composeMarkdownSkills(ids, workspaceId);
          if (composed.resolved.length === 0) {
            return { success: false, output: "", error: `None of the requested skills exist: ${composed.missing.join(", ")}.` };
          }
          const note = composed.missing.length > 0 ? `\n\n(skipped unknown skills: ${composed.missing.join(", ")})` : "";
          return { success: true, output: composed.body + note };
        } catch (err: any) {
          return { success: false, output: "", error: err?.message || String(err) };
        }
      },
    });

    // 18. Workspace Local (Zone A): read_workspace_local — L0 only.
    //
    // §15 gives L0 "a distinct tool and capability set compared with normal
    // Agents", and decision D4 renders that as a CAPABILITY boundary rather than
    // a wider path jail. Ordinary read_file / list_directory resolve through
    // resolveToolRoot() to the channel's EFFECTIVE root — Zone B, the mounted
    // repository — so they never reach Zone A at all. This tool is the one door
    // to Zone A, and `authLevelRequired: 0` closes it to every other tier:
    // ToolExecutor compares `agent.authorityLevel > authLevelRequired`, so 0 is
    // L0-only — the same shape as search_all_channels.
    //
    // Read-only on purpose. D5's safety argument is that authority-bearing config
    // lives in the workspace registry, OUTSIDE every root; an agent-writable Zone A
    // would move that boundary back inside a tree an agent can reach.
    this.register({
      id: "read_workspace_local",
      name: "read_workspace_local",
      displayName: "Read Workspace Local",
      description:
        "Inspect the Workspace Local zone: the workspace's own directory, holding workspace " +
        "configuration, agent and roster state, skills, instructions and channel history. Pass a " +
        "path to list a directory or read a file; omit it to list the zone root. Read-only. " +
        "(Restricted to Level 0 / Omniscient agents.)",
      category: "filesystem",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path inside the Workspace Local zone. Omit to list the zone root." },
        },
        required: [],
      },
      dangerLevel: "safe",
      effectClass: "read",
      authLevelRequired: 0,
      handler: async (args, ctx) => {
        try {
          const rawPath = typeof args?.path === "string" ? args.path.trim() : "";
          const relPath = rawPath || ".";

          const [{ resolveWorkspaceLocalRoot }, { isVisibleEntryName }] = await Promise.all([
            import("../Workspace/workspace-gate.js"),
            import("../Filesystem/filesystem-gate.js"),
          ]);
          const zoneARoot = await resolveWorkspaceLocalRoot(ctx?.workspaceId ?? null);

          // Fail loudly when Zone A is absent. Guard.getWorkspaceDir() falls back to
          // WORKSPACE_DIR when the root it was handed does not exist, so this
          // existence check is what stops the tool from reading a DIFFERENT
          // directory than the one it resolved.
          const rootStat = await fs.stat(zoneARoot).catch(() => null);
          if (!rootStat?.isDirectory()) {
            return { success: false, output: "", error: `Workspace Local zone does not exist: ${zoneARoot}` };
          }

          const resolved = await Guard.validatePath(relPath, zoneARoot);
          const targetStat = await fs.stat(resolved).catch(() => null);
          if (!targetStat) {
            return { success: false, output: "", error: `Path does not exist in the Workspace Local zone: ${relPath}` };
          }

          if (targetStat.isDirectory()) {
            const entries = await fs.readdir(resolved, { withFileTypes: true });
            const listed = (
              await Promise.all(
                entries
                  .filter((entry) => isVisibleEntryName(entry.name))
                  .map(async (entry) => {
                    const st = await fs.stat(path.join(resolved, entry.name)).catch(() => null);
                    if (!st) return null;
                    return { name: entry.name, type: st.isDirectory() ? "directory" : "file" };
                  }),
              )
            )
              .filter((entry): entry is { name: string; type: "directory" | "file" } => entry !== null)
              .sort((a, b) =>
                a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
              );
            return {
              success: true,
              output: JSON.stringify({ zone: "workspace-local", root: zoneARoot, path: relPath, entries: listed }, null, 2),
            };
          }

          const MAX_READ_BYTES = 1_048_576; // 1MB — same cap the other file tools use
          if (targetStat.size > MAX_READ_BYTES) {
            return {
              success: false,
              output: "",
              error: `File is ${targetStat.size} bytes, over the ${MAX_READ_BYTES}-byte read cap: ${relPath}`,
            };
          }
          const content = await fs.readFile(resolved, "utf8");
          return {
            success: true,
            output: JSON.stringify({ zone: "workspace-local", root: zoneARoot, path: relPath, content }, null, 2),
          };
        } catch (err: any) {
          return { success: false, output: "", error: err?.message || String(err) };
        }
      },
    });

    // 19. Zone A artifacts: create_artifact — L0+L1.
    //
    // Realizes the `artifact.create` capability (§21). The agent supplies a
    // type + body; the SERVER derives workspace, producer, run, and the file
    // path under the workspace artifactDir (`vfs/artifacts/<runId>/<id>.<ext>`
    // via artifactsGate.create). There is deliberately NO path/workspaceId/
    // producerAgent parameter — a free path would let an L1 agent escape the
    // artifact folder or clobber another run's file.
    //
    // `authLevelRequired: 1` admits L0+L1 and rejects L2/L3 non-omniscient
    // agents through the same executor comparison as every other tool. The
    // grant itself is universal (UNIVERSAL_TOOL_IDS) so default agents need no
    // toolkit edit; the level check is what keeps it L0+L1.
    this.register({
      id: "create_artifact",
      name: "create_artifact",
      displayName: "Create Artifact",
      description:
        "Produce a durable artifact (report, analysis, citations, generated file) " +
        "stored under the workspace artifact folder (vfs/artifacts) and attached to the run. " +
        "Pass the artifact type and its text body; the server assigns the id, path, workspace, and producer. " +
        "(Levels 0-1.)",
      category: "filesystem",
      sourceType: "native",
      parameters: {
        type: "object",
        properties: {
          type: {
            type: "string",
            description:
              "Artifact kind: reasoning_trace, execution_log, analysis_report, generated_component, task_result, runtime_snapshot, file, diff, report, citations.",
          },
          content: { type: "string", description: "Text body stored as the artifact content." },
          semanticTags: {
            type: "array",
            items: { type: "string" },
            description: "Optional tags for later retrieval.",
          },
          metadata: {
            type: "object",
            description: "Optional JSON metadata (e.g. channelId for event fan-out).",
          },
          dedupeKey: {
            type: "string",
            description: "Optional idempotency key: a retry with the same key in the same workspace returns the existing row.",
          },
        },
        required: ["type", "content"],
      },
      dangerLevel: "moderate",
      effectClass: "write",
      authLevelRequired: 1,
      handler: async (args, ctx) => {
        try {
          const ARTIFACT_TYPES = new Set([
            "reasoning_trace", "execution_log", "analysis_report", "generated_component",
            "task_result", "runtime_snapshot", "file", "diff", "report", "citations",
          ]);
          const type = typeof args?.type === "string" ? args.type.trim() : "";
          if (!ARTIFACT_TYPES.has(type)) {
            return { success: false, output: "", error: `Unknown artifact type "${type}".` };
          }
          const content = typeof args?.content === "string" ? args.content : "";
          if (!content) {
            return { success: false, output: "", error: "create_artifact requires a string content body." };
          }
          const agentId = ctx?.agentId;
          if (!agentId) {
            return { success: false, output: "", error: "create_artifact requires an agent context." };
          }
          const { artifactsGate } = await import("../Artifacts/artifacts-gate.js");
          const row = await artifactsGate.create({
            workspaceId: ctx?.workspaceId ?? "default",
            producerAgent: agentId,
            runId: (ctx?.runId as string | null | undefined) ?? null,
            type: type as never,
            contentRef: content,
            semanticTags: Array.isArray(args?.semanticTags)
              ? (args.semanticTags as unknown[]).filter((t): t is string => typeof t === "string")
              : [],
            metadata: (args?.metadata as Record<string, unknown> | undefined) ?? {},
            dedupeKey: typeof args?.dedupeKey === "string" ? (args.dedupeKey as string) : null,
          });
          return {
            success: true,
            output: JSON.stringify({ artifactId: row.id, path: row.path, type: row.artifactType }, null, 2),
          };
        } catch (err: any) {
          return { success: false, output: "", error: err?.message || String(err) };
        }
      },
    });

    // 20. Browser: browser_navigate / browser_screenshot — L0+L1. The session
    // and the page belong to the Browser domain; these handlers only map tool
    // args/ctx onto its gate.
    registerBrowserTools(this);

    // 21. Instructions: mount_instructions / discard_instructions — L0+L1+L2.
    // An agent mounts a markdown file as its OWN operating instructions; the
    // instruction modules and the agent's stack belong to Modules/Agents.
    registerInstructionTools(this);
  }
}

export const toolRegistry = new ToolRegistry();
