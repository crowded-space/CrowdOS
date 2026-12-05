import { fork } from "node:child_process";
import { existsSync } from "node:fs";

// First-run database migration: forks compiled server db/bootstrap.js (auto-runs main() on import, never import directly).
export interface EnsureDatabaseOptions {
  databaseUrl: string;
  /** Absolute candidate paths for compiled db/bootstrap.js (first hit wins). */
  bootstrapCandidates: string[];
  timeoutMs?: number;
}

export type EnsureDatabaseResult =
  | { status: "migrated" }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

const DEFAULT_TIMEOUT_MS = 120_000;

export async function ensureDatabase(opts: EnsureDatabaseOptions): Promise<EnsureDatabaseResult> {
  if (!opts.databaseUrl || opts.databaseUrl.trim().length === 0) {
    return { status: "skipped", reason: "DATABASE_URL is empty" };
  }
  const target = opts.bootstrapCandidates.find((p) => {
    try {
      return existsSync(p);
    } catch {
      return false;
    }
  });
  if (!target) {
    return {
      status: "skipped",
      reason: "server bootstrap bundle not found (run npm run db:push manually)",
    };
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise<EnsureDatabaseResult>((resolve) => {
    let done = false;
    const finish = (r: EnsureDatabaseResult): void => {
      if (done) return;
      done = true;
      resolve(r);
    };
    let child: ReturnType<typeof fork>;
    // ELECTRON_RUN_AS_NODE makes fork() run plain Node under Electron; capture stderr tail for diagnostics.
    const stderrTail: string[] = [];
    try {
      child = fork(target, [], {
        env: { ...process.env, DATABASE_URL: opts.databaseUrl, ELECTRON_RUN_AS_NODE: "1" },
        silent: true,
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrTail.push(chunk.toString());
        while (stderrTail.join("").length > 2048) stderrTail.shift();
      });
    } catch (err) {
      finish({ status: "failed", reason: `fork failed: ${(err as Error)?.message ?? String(err)}` });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore — child already gone
      }
      finish({ status: "failed", reason: `migration timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    if (typeof (timer as unknown as { unref?: () => void }).unref === "function") {
      (timer as unknown as { unref: () => void }).unref();
    }
    child.on("error", (err) => {
      clearTimeout(timer);
      finish({ status: "failed", reason: `migration process error: ${err?.message ?? String(err)}` });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) finish({ status: "migrated" });
      else {
        const tail = stderrTail.join("").trim().slice(-500);
        finish({
          status: "failed",
          reason: `bootstrap exited with code ${code ?? "unknown"}${tail ? ` — ${tail}` : " (is Postgres 16 running on 127.0.0.1?)"}`,
        });
      }
    });
  });
}
