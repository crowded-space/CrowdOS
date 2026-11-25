import { describe, expect, it } from 'vitest';
import { STOPPABLE_RUN_STATUSES, isStoppableRunStatus } from './run-stoppability';

// RUN-STOP-001: Stop's transport (socket user:cancel -> server
// register-socket-server.ts `cancelTargets` over the `activeRuns` registry)
// aborts only runs an in-process executor registered via `beginRun`
// (message-dispatch.ts). The pinned RunHeader, the Jobs table, and the roster
// Stop buttons must gate on that TRANSPORT reach, not merely on a legal edge
// to "cancelling" in run-state-machine.ts.
//
// 2026-11-18 audit MEDIUM-4 (corrected premise): this test previously treated
// created/queued as stoppable because the state machine allows a cancelling
// edge from them. A legal edge is not a reachable control: a created/queued
// run waits in the queue with no activeRuns entry, so user:cancel aborts
// nothing and only the server orphan sweep heals the stalled row later
// (orphan-sweep.ts). Parked (resumable/orphaned) runs likewise have no
// controller and use Retry / POST /api/runs/:id/resume.

const LIVE_STOPPABLE_STATUSES = [
  'starting',
  'running',
  'waiting_for_tool',
  'waiting_for_approval',
  'retrying',
  'compacting',
  'completing',
  'verifying',
] as const;

const NOT_STOPPABLE_STATUSES = [
  'created',
  'queued',
  'resumable',
  'orphaned',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
] as const;

describe('isStoppableRunStatus', () => {
  it('accepts every live in-process run state the cancel transport reaches', () => {
    for (const status of LIVE_STOPPABLE_STATUSES) {
      expect(isStoppableRunStatus(status)).toBe(true);
    }
    for (const status of STOPPABLE_RUN_STATUSES) {
      expect(isStoppableRunStatus(status)).toBe(true);
    }
  });

  it('rejects queue waits, parked, terminal, and already-stopping states', () => {
    for (const status of NOT_STOPPABLE_STATUSES) {
      expect(isStoppableRunStatus(status)).toBe(false);
    }
  });

  it('matches case-insensitively: RESUMABLE is still parked, Running is still live', () => {
    expect(isStoppableRunStatus('RESUMABLE')).toBe(false);
    expect(isStoppableRunStatus('Running')).toBe(true);
    expect(isStoppableRunStatus('RUNNING')).toBe(true);
    expect(isStoppableRunStatus('Completed')).toBe(false);
  });

  it('rejects null, undefined, empty, and unknown statuses', () => {
    expect(isStoppableRunStatus(null)).toBe(false);
    expect(isStoppableRunStatus(undefined)).toBe(false);
    expect(isStoppableRunStatus('')).toBe(false);
    expect(isStoppableRunStatus('bogus')).toBe(false);
  });
});
