import fsp from "node:fs/promises";
import path from "node:path";
import { isInsideRoot as sharedIsInsideRoot } from "../../Filesystem/filesystem-gate.js";
import { TtlCache } from "../../shared/core/ttl-cache.js";

export type CommandDecision = "ALLOW" | "ASK" | "DENY";
export type RiskLevel = "low" | "medium" | "high";

export interface CommandVerdict {
  decision: CommandDecision;
  reason: string;
  riskLevel: RiskLevel;
}

const legacyGuardEnabled = (): boolean => process.env.LEGACY_GUARD === "true";

const INTERPRETERS = new Set([
  "python", "python3", "python2", "py", "node", "deno", "bun", "ruby", "perl",
  "php", "bash", "sh", "zsh", "ksh", "dash", "fish",
]);
const VERSION_FLAGS = new Set(["-v", "--version", "-h", "--help", "-?", "/?"]);
const SAFE_BASES = new Set([
  "ls", "dir", "cat", "head", "tail", "echo", "pwd", "whoami", "date",
  "wc", "sort", "uniq", "jq", "tree", "grep", "findstr", "type",
]);
const GIT_READONLY = new Set([
  "status", "log", "diff", "branch", "show", "rev-parse", "describe", "shortlog", "ls-files",
]);
const PKG_MANAGERS = new Set([
  "npm", "pnpm", "yarn", "npx", "pnpx", "bunx", "yarnpkg", "pip", "pip3", "uv", "cargo",
]);
const PKG_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const PKG_LIFECYCLE = new Set([
  "run", "run-script", "exec", "x", "test", "install", "i", "add", "update", "upgrade",
  "remove", "rm", "uninstall", "ci", "clean", "rebuild", "link", "unlink", "create",
  "init", "dlx", "publish", "pack", "audit", "outdated", "start", "stop", "restart",
]);

const DENY_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-rf\b/, reason: "Recursive delete (rm -rf) is destructive" },
  { pattern: /\bshutdown\b|\breboot\b|\bhalt\b/, reason: "System shutdown/reboot" },
  { pattern: /\bmkfs\b|\bdd\s+if=/, reason: "Filesystem destructive operation" },
  { pattern: /\bformat\b.*\b\/fs:/i, reason: "Disk format" },
  { pattern: /\bdrop\s+(database|table)\b/, reason: "Database drop" },
  { pattern: /\btruncate\b.*\btable\b/, reason: "Database truncate" },
  { pattern: /\bdel\s+\/s\b|\brd\s+\/s\b/, reason: "Recursive Windows delete" },
  { pattern: /\bchmod\s+-r\b|\bchown\s+-r\b/, reason: "Recursive permission change" },
  { pattern: /\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/, reason: "Pipe into shell is remote code execution" },
  { pattern: /\|\s*(powershell|pwsh|pwsh32)\b/i, reason: "Pipe into PowerShell is remote code execution" },
  { pattern: /\|\s*(iex|invoke-expression)\b/i, reason: "Pipe into Invoke-Expression is remote code execution" },
  { pattern: /\b(iex|invoke-expression)\b/i, reason: "Invoke-Expression executes arbitrary code" },
  { pattern: /:()\{\s*:\|:&\s*\};:/, reason: "Fork bomb" },
  { pattern: /\bpython3?\s+(-c|--command)\b/, reason: "Inline Python execution requires approval" },
  { pattern: /\bperl\s+(-e|--execute)\b/, reason: "Inline Perl execution requires approval" },
  { pattern: /\bruby\s+(-e|--eval)\b/, reason: "Inline Ruby execution requires approval" },
  { pattern: /\bphp\s+(-r|--run)\b/, reason: "Inline PHP execution requires approval" },
  { pattern: /\b(ba|z|da|k)?sh\s+-c\b/, reason: "Shell -c inline execution requires approval" },
  { pattern: /\bnode\s+(-e|--eval|-p|--print)\b/, reason: "Inline Node execution requires approval" },
  { pattern: /\bpowershell\b.*(-enc|-e\b|-command\b)/i, reason: "PowerShell inline/encoded command" },
  { pattern: /\$\(.+\)|\`.+\`/, reason: "Command substitution" },
  { pattern: />\s*\/etc\/|>\s*\/usr\//, reason: "Redirection to system directory" },
  { pattern: /\benv\s*=\s*|export\s+\w+=/, reason: "Environment manipulation" },
  { pattern: /^\s*\/\w+.*/, reason: "Absolute path execution requires approval" },
  { pattern: /\bnc\s+-l\b|\bnetcat\b/, reason: "Network listener" },
  { pattern: /\bnc(\.exe)?\b.*\s(-e)\b/i, reason: "netcat -e spawns shells" },
  { pattern: /\bchmod\s+777\b/, reason: "Overly permissive chmod" },
  { pattern: /\b(authorized_keys|known_hosts)\b/, reason: "SSH credential file access" },
  { pattern: /\bhistory\s+-c\b|\bbash_history\b|\bshred\b/, reason: "Audit/history tampering" },
  { pattern: /\breg\s+add\b|\bschtasks\s+\/create\b|\bat\s+\\\\/i, reason: "Persistence mechanism (registry/scheduled task)" },
  { pattern: /%[a-z0-9_]+%/i, reason: "Windows environment variable expansion is blocked" },
  { pattern: /\^/, reason: "Shell caret escape sequence is blocked" },
];

const ASK_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bsudo\b/, reason: "Elevated privilege (sudo)" },
  { pattern: /\bnpm\s+install\b|\byarn\s+add\b|\bpip3?\s+install\b/, reason: "Package installation" },
  { pattern: /\bgit\s+push\b|\bgit\s+pull\b/, reason: "Git remote operation" },
  { pattern: /\bdocker\b|\bpodman\b/, reason: "Container operation" },
  { pattern: /\bcurl\b|\bwget\b|\binvoke-webrequest\b/i, reason: "Network fetch" },
  { pattern: /\bssh\b|\bscp\b/, reason: "Remote access" },
  { pattern: /\bmake\b|\bcmake\b/, reason: "Build system" },
  { pattern: /\bkill\b|\bpkill\b|\btaskkill\b/, reason: "Process termination" },
  { pattern: /\benv\b|\bprintenv\b/, reason: "Environment inspection" },
  { pattern: />\s*\S+/, reason: "File redirection" },
  // 2026-09-26 audit fix: input redirection could feed a blacklisted file into a
  // whitelisted command (`cat < .env`) without ever touching the `>` ASK rule.
  { pattern: /<\s*\S+/, reason: "Input redirection" },
  { pattern: /\|\s*\w+/, reason: "Shell pipeline" },
  { pattern: /\bchmod\b|\bchown\b|\bicacls\b/, reason: "Permission change" },
  { pattern: /\bcrontab\b/, reason: "Scheduled job modification" },
];

// 2026-09-26 audit fix: credential-shaped names added (.npmrc/.netrc/id_rsa/*.pem/secrets.*);
// `*` entries glob-match the lowercase basename only (legacy entries also scan path segments).
const SENSITIVE_FILE_BLACKLIST = [
  "credentials.json", "package-lock.json", ".git",
  ".npmrc", ".netrc", "id_rsa", "*.pem", "secrets.*",
  "workspace.json", "api-keys.json",
];

// Git flags that override config/repo paths or invoke arbitrary binaries/diff outside repo.
const GIT_DANGEROUS_FLAG_RE =
  /^-(?:c\b|c.|C\b|-config|-git-dir|-work-tree|-exec-path|-upload-pack|-no-index)/i;

export class Guard {
  // ponytail: TtlCache FIFO eviction (Map insertion order, O(1)) — old sort-by-timestamp was O(n log n).
  private static existsCache = new TtlCache<boolean>(5_000, 200);
  // ponytail: root realpath cached 5s (was 60s) — a longer window lets a
  // symlink swap validate against a stale root. Per-op realpathSync blocked
  // the loop, so a short cache stays instead of none.
  private static rootRealCache = new TtlCache<string>(5_000, 200);
  private static async cachedExists(p: string): Promise<boolean> {
    const cached = Guard.existsCache.get(p);
    if (cached !== undefined) return cached;
    try {
      await fsp.access(p);
      Guard.existsCache.set(p, true);
      return true;
    } catch {
      return false;
    }
  }
  /**
   * Resolve a workspace's Zone A directory.
   *
   * `customRoot` may be either an absolute workspace root (the registry's
   * `rootPath`) or a bare workspace id, in which case the conventional
   * `<sandbox>/<id>` layout is tried.
   *
   * There is deliberately **no `process.cwd()` fallback**. That fallback made
   * an unresolvable workspace silently resolve to the CrowdOS installation
   * itself, so an agent with no configured root could read and write the
   * running server's own source tree. An unresolvable root is a configuration
   * error and must fail loudly instead of quietly widening the jail.
   */
  static async getWorkspaceDir(customRoot?: string): Promise<string> {
    if (customRoot) {
      if (path.isAbsolute(customRoot)) {
        if (await Guard.cachedExists(customRoot)) {
          return path.resolve(customRoot);
        }
      } else {
        const sandboxBase = path.resolve(process.env.WORKSPACE_DIR?.trim() || path.join(process.cwd(), "sandbox"));
        const sandboxPath = path.resolve(sandboxBase, customRoot);
        if (
          sandboxPath !== sandboxBase &&
          Guard.isInsideRoot(sandboxPath, sandboxBase) &&
          (await Guard.cachedExists(sandboxPath))
        ) {
          return sandboxPath;
        }
      }
    }
    throw new Error(
      `Access Denied: no resolvable workspace root for ${customRoot ? `"${customRoot}"` : "this agent"}. ` +
        "Configure the workspace root (Zone A) or attach a repository mount before using file tools."
    );
  }

  // Shared anchored containment check — single impl lives in the Filesystem domain
  // (re-exported through its gate; §2 forbids importing past the gate).
  static isInsideRoot = sharedIsInsideRoot;

  private static async getRootReal(root: string): Promise<string> {
    const cached = Guard.rootRealCache.get(root);
    if (cached) return cached;
    let rootReal: string;
    try {
      rootReal = await fsp.realpath(root);
    } catch {
      rootReal = path.resolve(root);
    }
    Guard.rootRealCache.set(root, rootReal);
    return rootReal;
  }

  private static async resolveRealDeep(target: string): Promise<string> {
    try {
      return await fsp.realpath(target);
    } catch (err: any) {
      if (err && err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
    }
    const segments: string[] = [];
    let current = path.resolve(target);
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(current, ...segments);
      segments.unshift(path.basename(current));
      try {
        const base = await fsp.realpath(parent);
        return path.resolve(base, ...segments);
      } catch (err: any) {
        if (err && err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
        current = parent;
      }
    }
  }

  private static isBlacklistedFile(filename: string, fullPathForSegScan: string): boolean {
    return SENSITIVE_FILE_BLACKLIST.some((bf) => {
      if (bf.includes("*")) {
        const re = new RegExp(`^${bf.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
        return re.test(filename);
      }
      return filename === bf || fullPathForSegScan.includes(`${path.sep}${bf}${path.sep}`);
    });
  }

  /** Single source of truth for Guard's sensitive-file blacklist (shared by read/search tools). */
  static isPathBlacklisted(targetPath: string): boolean {
    const filename = path.basename(targetPath).toLowerCase();
    const isEnvFile = filename === ".env" || filename.startsWith(".env.");
    const lowerCandidate = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
    return isEnvFile || Guard.isBlacklistedFile(filename, lowerCandidate);
  }

  static async validatePath(targetPath: string, workspaceRoot?: string): Promise<string> {
    const root = await Guard.getWorkspaceDir(workspaceRoot);

    if (legacyGuardEnabled()) {
      return Guard.legacyValidatePath(targetPath, root);
    }

    // Fast-path: clean input without traversal markers skips the ancestor walk
    // when a single realpath succeeds (existing files — the common read path).
    const hasMarkers =
      targetPath.includes("..") || targetPath.includes("\0") || targetPath.includes(":");
    const rootReal = await Guard.getRootReal(root);
    const absolutePath = path.resolve(rootReal, targetPath);

    let candidateReal: string;
    if (!hasMarkers) {
      try {
        const fast = await fsp.realpath(absolutePath);
        if (!Guard.isInsideRoot(fast, rootReal)) {
          throw new Error(`Access Denied: Path "${targetPath}" breaks out of workspace directory.`);
        }
        candidateReal = fast;
      } catch (err: any) {
        if (err && /breaks out/.test(err?.message ?? "")) throw err;
        if (err && err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
        candidateReal = await Guard.resolveRealDeep(absolutePath);
      }
    } else {
      candidateReal = await Guard.resolveRealDeep(absolutePath);
    }

    if (!Guard.isInsideRoot(candidateReal, rootReal)) {
      throw new Error(`Access Denied: Path "${targetPath}" breaks out of workspace directory.`);
    }

    const filename = path.basename(candidateReal).toLowerCase();
    const isEnvFile = filename === ".env" || filename.startsWith(".env.");
    const lowerCandidate =
      process.platform === "win32" ? candidateReal.toLowerCase() : candidateReal;
    if (isEnvFile || Guard.isBlacklistedFile(filename, lowerCandidate)) {
      throw new Error(`Access Denied: File "${filename}" is in the system blacklist.`);
    }

    // ponytail: TOCTOU ceiling — the caller opens `candidateReal` after this
    // return; a symlink swap in that window is not closed here. Close it by
    // opening first (O_NOFOLLOW) and validating the fd if that ever matters.
    return candidateReal;
  }

  private static legacyValidatePath(targetPath: string, root: string): string {
    const absolutePath = path.resolve(root, targetPath);

    const normalizedRoot = path.normalize(root).toLowerCase();
    const normalizedTarget = path.normalize(absolutePath).toLowerCase();

    // Separator-aware prefix: bare startsWith lets /sandbox/ws-evil pass a
    // /sandbox/ws jail. Exact match or separator-terminated prefix only.
    if (normalizedTarget !== normalizedRoot && !normalizedTarget.startsWith(normalizedRoot + path.sep)) {
      throw new Error(`Access Denied: Path "${targetPath}" breaks out of workspace directory.`);
    }

    const filename = path.basename(absolutePath).toLowerCase();
    const isEnvFile = filename === ".env" || filename.startsWith(".env.");
    if (isEnvFile || Guard.isBlacklistedFile(filename, normalizedTarget)) {
      throw new Error(`Access Denied: File "${filename}" is in the system blacklist.`);
    }

    return absolutePath;
  }

  static tokenizeCommand(command: string): string[] {
    const tokens: string[] = [];
    let current = "";
    let quote: string | null = null;
    for (const ch of command) {
      if (quote) {
        if (ch === quote) quote = null;
        else current += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (current) {
          tokens.push(current);
          current = "";
        }
        continue;
      }
      current += ch;
    }
    if (current) tokens.push(current);
    return tokens;
  }

  private static splitSegments(command: string): string[] {
    // 2026-09-26 audit fix: bare `&`/`;` are separators too — `git status & node evil.js`
    // previously stayed ONE segment and classified via git's read-only subcommand
    // (CRITICAL-1). `&&` alternative first so two-char operators win over the class.
    return command
      .split(/&&|[;&|\n\r]/g)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private static baseName(token: string): string {
    const replaced = token.replace(/\\/g, "/");
    const base = replaced.slice(replaced.lastIndexOf("/") + 1).toLowerCase();
    return base.replace(/\.(exe|cmd|bat)$/, "");
  }

  private static isVersionOnly(args: string[]): boolean {
    return args.length > 0 && args.every((a) => VERSION_FLAGS.has(a.toLowerCase()));
  }

  private static classifySegment(tokens: string[]): string | null {
    if (tokens.length === 0) return null;
    const base = Guard.baseName(tokens[0]);
    const args = tokens.slice(1);

    if (INTERPRETERS.has(base)) {
      if (Guard.isVersionOnly(args)) return null;
      return `Interpreter execution (${base}) requires approval`;
    }

    if (base === "find") {
      const dangerFlags = ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprintf", "-fprint"];
      if (args.some((a) => dangerFlags.includes(a.toLowerCase()))) {
        return "find with destructive/exec flags (-exec/-delete) requires approval";
      }
      return "find requires approval (SEC-3)";
    }

    if (PKG_MANAGERS.has(base)) {
      if (Guard.isVersionOnly(args)) return null;
      if (PKG_RUNNERS.has(base) && args.length > 0) {
        return `Package runner executes arbitrary packages (${base} ${args[0]}) requires approval`;
      }
      const sub = args.find((a) => !a.startsWith("-"));
      if (!sub) return `Package manager execution (${base}) requires approval`;
      if (PKG_LIFECYCLE.has(sub.toLowerCase())) {
        return `Package manager lifecycle (${base} ${sub}) requires approval`;
      }
      return null;
    }

    if (base === "git") {
      const dangerousFlag = args.find((a) => GIT_DANGEROUS_FLAG_RE.test(a));
      if (dangerousFlag) {
        return `Git flag (${dangerousFlag}) requires approval`;
      }
      return null;
    }

    if (base === "sort") {
      if (args.some((a) => /^(?:-[a-zA-Z]*o|--output(?:=|$))/.test(a))) {
        return "sort output redirection (-o/--output) requires approval";
      }
      return null;
    }

    return null;
  }

  private static isAllowableSegment(tokens: string[]): boolean {
    if (tokens.length === 0) return false;
    const base = Guard.baseName(tokens[0]);
    const args = tokens.slice(1);

    if (base === "sort" && args.some((a) => /^(?:-[a-zA-Z]*o|--output(?:=|$))/.test(a))) {
      return false;
    }

    if (SAFE_BASES.has(base)) return true;

    if (base === "git") {
      if (args.some((a) => GIT_DANGEROUS_FLAG_RE.test(a))) return false;
      const sub = args.find((a) => !a.startsWith("-"))?.toLowerCase();
      return !!sub && GIT_READONLY.has(sub);
    }

    if (INTERPRETERS.has(base) || PKG_MANAGERS.has(base)) {
      return Guard.isVersionOnly(args);
    }

    return false;
  }

  static evaluateCommand(command: string): CommandVerdict {
    if (legacyGuardEnabled()) {
      return Guard.legacyEvaluateCommand(command);
    }

    const cmdLower = command.toLowerCase().trim();
    const cmd = command.trim();
    const normalized = Guard.tokenizeCommand(cmd).join(" ");
    const normalizedLower = normalized.toLowerCase();

    for (const { pattern, reason } of DENY_PATTERNS) {
      if (
        pattern.test(cmdLower) ||
        pattern.test(cmd) ||
        pattern.test(normalizedLower) ||
        pattern.test(normalized)
      ) {
        return { decision: "DENY", reason, riskLevel: "high" };
      }
    }

    for (const segment of Guard.splitSegments(cmd)) {
      const reason = Guard.classifySegment(Guard.tokenizeCommand(segment));
      if (reason) {
        return { decision: "ASK", reason, riskLevel: "medium" };
      }
    }

    for (const { pattern, reason } of ASK_PATTERNS) {
      if (pattern.test(cmdLower)) {
        return { decision: "ASK", reason, riskLevel: "medium" };
      }
    }

    const segments = Guard.splitSegments(cmd).map((s) => Guard.tokenizeCommand(s));
    if (segments.length > 0 && segments.every((t) => Guard.isAllowableSegment(t))) {
      return { decision: "ALLOW", reason: "Safe read/inspect command", riskLevel: "low" };
    }

    return { decision: "ASK", reason: "Unrecognized command requires approval", riskLevel: "medium" };
  }

  private static legacyEvaluateCommand(command: string): CommandVerdict {
    const cmdLower = command.toLowerCase().trim();
    const cmd = command.trim();
    const normalized = Guard.tokenizeCommand(cmd).join(" ");
    const normalizedLower = normalized.toLowerCase();

    for (const { pattern, reason } of DENY_PATTERNS) {
      if (
        pattern.test(cmdLower) ||
        pattern.test(cmd) ||
        pattern.test(normalizedLower) ||
        pattern.test(normalized)
      ) {
        return { decision: "DENY", reason, riskLevel: "high" };
      }
    }

    for (const { pattern, reason } of ASK_PATTERNS.concat([
      { pattern: /\bnode\b(\s|$)|\bpython3?\b(\s|$)|\bruby\b(\s|$)|\bphp\b(\s|$)|\bgo\s+run\b/, reason: "Interpreter execution" },
    ])) {
      if (pattern.test(cmdLower)) {
        return { decision: "ASK", reason, riskLevel: "medium" };
      }
    }

    const allowPrefixes = [
      "ls", "dir", "cat ", "head ", "tail ", "echo ", "pwd", "whoami", "date", "node -v", "npm -v",
      "git status", "git diff", "git log", "git branch", "npm run build", "npm test", "npm run test",
      "grep ", "find ", "wc ", "sort ", "uniq ", "jq ", "tree ",
    ];
    if (allowPrefixes.some((p) => cmdLower.startsWith(p))) {
      return { decision: "ALLOW", reason: "Safe read/inspect command", riskLevel: "low" };
    }

    return { decision: "ASK", reason: "Unrecognized command requires approval", riskLevel: "medium" };
  }

  private static isApprovalsEnabled(): boolean {
    return process.env.APPROVALS_ENABLED === "true";
  }

  static validateCommand(command: string): void {
    const result = Guard.evaluateCommand(command);
    if (result.decision === "DENY") {
      throw new Error(`Safety DENY: ${result.reason}. Command blocked: "${command.slice(0, 120)}"`);
    }
    if (result.decision === "ASK") {
      if (!Guard.isApprovalsEnabled()) {
        // Rollback: APPROVALS_ENABLED=false → ASK behaves as DENY (today)
        throw new Error(
          `Safety ASK: ${result.reason}. Command requires approval (not yet granted): "${command.slice(0, 120)}"`
        );
      }
      // APR-1: approvals enabled → ASK is tri-state, caller (ToolExecutor) pauses
      // WAITING_FOR_APPROVAL and awaits grant/deny via Approvals domain.
      // validateCommand deliberately does NOT throw here; evaluateCommand already
      // classified risk. ToolExecutor will create approval_requests, emit
      // approval.requested, and block until decision.
    }
  }

  static isCommandWhitelisted(command: string): boolean {
    return Guard.evaluateCommand(command).decision === "ALLOW";
  }

  /**
   * CRITICAL-2 (2026-09-26): the ALLOW-safe bases (cat/head/dir/…) accept
   * path arguments but never ran them through `validatePath`, so a whitelisted
   * command could read `.env` or `../` out of the jail. `evaluateCommand` is
   * sync (tests call it sync), so this is a separate async pass the terminal
   * handlers await before spawning — one throw = Access Denied, same wording
   * as the file tools.
   */
  static async validateCommandPaths(command: string, workspaceRoot?: string): Promise<void> {
    for (const segment of Guard.splitSegments(command)) {
      const tokens = Guard.tokenizeCommand(segment);
      if (tokens.length === 0) continue;
      const base = Guard.baseName(tokens[0]);
      const isGit = base === "git";
      if (!SAFE_BASES.has(base) && !isGit) continue;
      for (const raw of tokens.slice(1)) {
        if (isGit && raw.startsWith("-")) continue;
        for (const candidate of Guard.pathLikeArgs(raw, isGit)) {
          await Guard.validatePath(candidate, workspaceRoot); // throws Access Denied
        }
      }
    }
  }

  private static pathLikeArgs(token: string, isGit = false): string[] {
    if (!token) return [];
    // win32 command switches (`dir /a`, `findstr /i`, `tree /f`) are not paths.
    if (process.platform === "win32" && /^\/[a-zA-Z](:[a-zA-Z0-9._-]+)?$/.test(token)) return [];
    if (token.startsWith("-")) {
      // `--flag=path` still carries a path — validate the value half.
      const eq = token.indexOf("=");
      return eq > 0 && eq < token.length - 1 ? [token.slice(eq + 1)] : [];
    }
    const candidates: string[] = [];
    const looksLikePath =
      token.includes("/") || token.includes("\\") || token.includes(".") ||
      token.includes("~") || token.includes(":");
    if (looksLikePath) candidates.push(token);
    if (isGit && !token.includes("://")) {
      const revColon = /^[A-Za-z0-9_.~^@{}-]{2,}:(.+)$/.exec(token);
      if (revColon && revColon[1]) {
        candidates.push(...Guard.pathLikeArgs(revColon[1], false));
      }
    }
    return candidates;
  }
}
