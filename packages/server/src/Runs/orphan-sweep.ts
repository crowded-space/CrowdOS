import { inArray, lt, and, asc, or } from "drizzle-orm";
import { getDb, isDatabaseConfigured, runWithDb } from "../shared/config/database.js";
import { forEachWorkspaceDb } from "../workspace/workspace-gate.js";
import { runs } from "../db/schema.js";
import { applyTransition } from "./runs-repository.js";
import type { EventBroker } from "../event-broker/event-broker-gate.js";
import { emitRunStatus } from "../shared/core/run-status-emitter.js";

const ORPHAN_AFTER_MS = (() => {
  const raw = Number(process.env.ORPHAN_AFTER_MS);
  return Number.isFinite(raw) && raw >= 10_000 ? raw : 60_000;
})();

// Non-heartbeating states (created = queued-to-BullMQ wait, queued = waiting for
// pickup) sit still until an executor touches them, so the 60s live threshold
// would reap a merely-slow queue. ponytail: 10× derived factor, no env flag —
// raise this to its own ORPHAN_PENDING_AFTER_MS if backlogs outrun 10 min.
const PENDING_ORPHAN_AFTER_MS = ORPHAN_AFTER_MS * 10;
const PENDING_ORPHAN_STATUSES = ["created", "queued"] as const;

function resolveSweepIntervalMs(): number {
  const raw = Number(process.env.ORPHAN_SWEEP_MS);
  if (Number.isFinite(raw) && raw >= 5_000) return raw;
  return 30_000;
}

const LIVE_ORPHAN_STATUSES: Array<(typeof runs.$inferSelect)["status"]> = [
  // P01: waiting_for_approval intentionally excluded — approval waits (up to
  // 5min) + long LLM calls outlive the 60s threshold; live runs stay fresh
  // via the 15s touchRunHeartbeat in runtime-executor.
  "running",
  "starting",
  "completing",
  "waiting_for_tool",
  "retrying",
  "compacting",
  "verifying",
  // Self-heal: a crash between the orphaned→resumable hops (or between
  // cancelling→cancelled in cancelRun) strands these rows forever since the
  // second hop never ran. Re-select them so the next sweep finishes the move.
  "orphaned",
  "cancelling",
];

export async function sweepOrphanedRuns(broker: EventBroker): Promise<number> {
  const cutoff = new Date(Date.now() - ORPHAN_AFTER_MS);
  const pendingCutoff = new Date(Date.now() - PENDING_ORPHAN_AFTER_MS);
  let swept = 0;
  const sweepOneDb = async () => {
    try {
      const db = getDb();
      const stale = await db
        .select()
        .from(runs)
        .where(
          or(
            and(inArray(runs.status, LIVE_ORPHAN_STATUSES as never), lt(runs.updatedAt, cutoff)),
            and(inArray(runs.status, PENDING_ORPHAN_STATUSES as never), lt(runs.updatedAt, pendingCutoff))
          )
        )
        .orderBy(asc(runs.updatedAt))
        .limit(50)
        .for("update", { skipLocked: true });
      for (const run of stale) {
        // Keep every transition on the owning workspace's handle: without the
        // row scope a split-DB sweep can read from one database and write
        // through another. Workspace-less rows keep the legacy unscoped path.
        const scope = run.workspaceId ? { workspaceId: run.workspaceId } : {};
        // Self-heal stranded intermediate states from a prior crashed sweep.
        if (run.status === "orphaned") {
          const healed = await applyTransition(run.id, "resumable", { reason: "orphan_marked_resumable", ...scope });
          if (healed && healed.changed) {
            // audit MEDIUM-5: buffered emit — a broker hiccup must not drop the heal.
            await emitRunStatus(broker, {
              runId: healed.row.id,
              agentId: healed.row.agentId,
              channelId: healed.row.channelId,
              workspaceId: healed.row.workspaceId,
              runtimeType: healed.row.runtimeType,
              status: healed.to,
              from: healed.from,
              reason: healed.reason,
              errorCode: healed.row.errorCode,
            }, { channelId: healed.row.channelId });
            swept++;
          }
          continue;
        }
        if (run.status === "cancelling") {
          const healed = await applyTransition(run.id, "cancelled", { reason: "cancel_sweep_heal", ...scope });
          if (healed && healed.changed) {
            await emitRunStatus(broker, {
              runId: healed.row.id,
              agentId: healed.row.agentId,
              channelId: healed.row.channelId,
              workspaceId: healed.row.workspaceId,
              runtimeType: healed.row.runtimeType,
              status: healed.to,
              from: healed.from,
              reason: healed.reason,
              errorCode: healed.row.errorCode,
            }, { channelId: healed.row.channelId });
            swept++;
          }
          continue;
        }
        const toOrphan = await applyTransition(run.id, "orphaned", { reason: "orphan_sweep_stale", ...scope });
        if (!toOrphan || !toOrphan.changed) continue;
        await emitRunStatus(broker, {
          runId: toOrphan.row.id,
          agentId: toOrphan.row.agentId,
          channelId: toOrphan.row.channelId,
          workspaceId: toOrphan.row.workspaceId,
          runtimeType: toOrphan.row.runtimeType,
          status: toOrphan.to,
          from: toOrphan.from,
          reason: toOrphan.reason,
          errorCode: toOrphan.row.errorCode,
        }, { channelId: toOrphan.row.channelId });
        const toResumable = await applyTransition(run.id, "resumable", { reason: "orphan_marked_resumable", ...scope });
        if (toResumable && toResumable.changed) {
          await emitRunStatus(broker, {
            runId: toResumable.row.id,
            agentId: toResumable.row.agentId,
            channelId: toResumable.row.channelId,
            workspaceId: toResumable.row.workspaceId,
            runtimeType: toResumable.row.runtimeType,
            status: toResumable.to,
            from: toResumable.from,
            reason: toResumable.reason,
            errorCode: toResumable.row.errorCode,
          }, { channelId: toResumable.row.channelId });
        }
        swept++;
      }
    } catch (err) {
      console.warn("[orphanSweep] sweep failed:", (err as Error)?.message || err);
    }
  };
  await forEachWorkspaceDb((db) => runWithDb(db, sweepOneDb));
  // Workspace-less creates land on the shared handle (resolveDb's fallback);
  // sweep it too or those rows are immortal. Best-effort: no DATABASE_URL
  // configured means nothing to sweep.
  if (isDatabaseConfigured()) await sweepOneDb();
  return swept;
}

let started = false;
let timer: ReturnType<typeof setInterval> | null = null;

export function startRunOrphanSweeper(broker: EventBroker): void {
  if (started) return;
  started = true;
  const interval = resolveSweepIntervalMs();
  timer = setInterval(() => { void sweepOrphanedRuns(broker); }, interval);
  timer.unref?.();
  console.log(`[orphanSweep] Active — sweep every ${interval}ms, orphan threshold ${ORPHAN_AFTER_MS}ms`);
}
