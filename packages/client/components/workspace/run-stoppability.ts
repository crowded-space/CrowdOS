/**
 * Run states where Stop is a live control.
 *
 * Stop's transport (socket `user:cancel` -> server register-socket-server.ts
 * `cancelTargets` over `activeRuns`) aborts only runs an in-process executor
 * registered via `beginRun` (message-dispatch.ts). This set is therefore the
 * live in-process states, not every state with a legal `cancelling` edge in
 * packages/server/src/runs/run-state-machine.ts: `created` and `queued` are
 * queue waits with no registered controller, so a Stop there is a silent
 * no-op (the server orphan sweep reaps a stalled pending run later). Parked
 * states (`resumable`, `orphaned`) likewise have no controller: use Retry /
 * POST /api/runs/:id/resume instead. Terminal states are immutable, and
 * `cancelling` is already stopping.
 */
export const STOPPABLE_RUN_STATUSES: readonly string[] = [
  'starting',
  'running',
  'waiting_for_tool',
  'waiting_for_approval',
  'retrying',
  'compacting',
  'completing',
  'verifying',
];

export function isStoppableRunStatus(status: string | null | undefined): boolean {
  if (typeof status !== 'string') return false;
  return STOPPABLE_RUN_STATUSES.includes(status.toLowerCase());
}
