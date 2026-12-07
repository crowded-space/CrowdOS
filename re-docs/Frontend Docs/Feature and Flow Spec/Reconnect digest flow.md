# Reconnect digest flow
> Type: Flow · Status: aligned · Updated: 2026-11-18
## Intent
Survive a dropped socket without losing history: show offline state, replay the missed gap on reconnect, summarize it, then resume live render.
## Architectural decision
- [Observed] Gap replay is REST-based (`/api/events/recent?afterSeq`), not socket backlog — reconnect fetches what the seq cursor missed (`crowd-os-store.ts:589-595`). The endpoint serves the server's §29 local event log (append-only, per channel) and is no longer a no-op: as of 2026-09-21 it returns real events ordered ascending by `seq`, with `afterSeq` exclusive.
- [Observed] The digest banner is summary-only; missed `message:new` payloads are merged into state separately, so the banner can auto-clear without losing data (`crowd-os-store.ts:623-645`).
- [Observed] A module-level `wasDisconnected` flag gates gap-fetch so a first connect only rejoins, while a post-drop connect replays (`crowd-os-store.ts:569,656-663`).
- [Observed] Reconnect replay covers every channel of the ACTIVE workspace, not just the active one: `activeWorkspaceChannelIds` (top-level + categorized, deduped) drives a per-channel replay from each channel's own persisted seq cursor. Every replayed channel projects `run.status_changed` into the jobs slice through the shared `projectJobStatusEvent` (`job-projection.ts` — the same row model live ingestion uses; audit HIGH-1), batched into one set + one `persistJobsByRun` per channel gap; message merge and the digest banner stay active-channel-only (`crowd-os-store.ts` connect handler + `fetchGapAndDigest`).
- [Observed] The persistent degraded-state strip carries one recovery action: socket/browser loss retries `socket.connect()`; database-degraded local mode opens the workspace settings overview.
## How it works
1. Disconnect: socket `disconnect` sets `wasDisconnected = true` and shows an "Offline — reconnecting…" banner (`crowd-os-store.ts:667-671`); `connect_error` shows a retrying banner (`crowd-os-store.ts:672-674`).
2. Reconnect: socket auto-reconnects same-origin with 1 s → 5 s backoff and rejoins the persisted channel on every `connect` (`src/config/socket.ts:16-28,98-105`).
3. Replay gap: on `connect` after a disconnect, the store clears `wasDisconnected` and calls `emitChannelJoinDebounced(activeCh)` immediately without blocking on serial gap fetches, then runs `fetchGapAndDigest` (sending `x-workspace-id`, `x-pin`, and `x-api-key` headers) concurrently across EVERY channel of the active workspace via `Promise.allSettled` (`seqCursors[id] ?? 0`); the active channel keeps the full replay while the others run `fetchGapAndDigest` in jobs-only mode (`crowd-os-store.ts` connect handler).
4. Merge: gap events persist seq per event; the active channel dedupes `message:new` payloads by id into `messages` and caps/persists the mirror; EVERY replayed channel projects `run.status_changed` into `jobsByRun` + `runRuntimeByRun` through `projectJobStatusEvent` — one batched set + one `persistJobsByRun` per channel gap — so job cards can no longer go permanently stale after a reconnect (audit HIGH-1).
5. Digest: active-channel-only — run completions/failures (`payload?.status ?? payload?.to`) and new-message counts from the ACTIVE channel's gap compose a "While you were away: …" banner that auto-clears after ~9 s (`crowd-os-store.ts`).
6. Resume render: `MainChatArea` toasts the digest on visibility and renders the inline banner until cleared (`MainChatArea.tsx:54,149-151,778-788`); channel switches also gap-fetch on entry when a cursor exists (`crowd-os-store.ts:2483-2488`).
6. Resume render: `MainChatArea` fires a `Connection update` toast carrying the digest message and renders the inline banner with a named `Dismiss connection notice` control until cleared (`MainChatArea.tsx:149-152,789-799`); channel switches also gap-fetch on entry when a cursor exists (`crowd-os-store.ts:2483-2488`).
7. Manual recovery: `OfflineBanner.tsx` uses connectivity state to show either Retry connection (calls `socket.connect()` while disconnected) or Database settings (opens settings overview via `App.tsx`); Retry and Dismiss are distinct — Retry re-handshakes, Dismiss only clears the viewed notice.

## What the server guarantees on replay
- `afterSeq` is exclusive and the returned events are ascending by `seq`.
- `lastSeq` is the highest seq returned, or the channel's current head when nothing is after `afterSeq` — so a caught-up client sees `events: []` plus a head and can distinguish "nothing missed" from "no log".
- An absent log answers `events: []` with `lastSeq: 0`; the server never fabricates an event.
- Streaming chunks (`message:stream`) are never in the log (they are ephemeral), so replay only ever contains durable state transitions — a missed stream is recovered from the final `message:new`, not from the gap.
- The event `seq` space is independent of the message `sequenceNumber` space. The store's single per-channel cursor is advanced by both, which is safe in the direction that matters (a message-derived cursor under-selects and replay re-delivers, deduped by message id) but is the flow's known weak point — see Open gaps.
## Components involved
| Area doc | Role |
|---|---|
| <../Domain Spec/Stores.md> | Owns seq cursors, `fetchGapAndDigest`, the shared `projectJobStatusEvent` row model (`job-projection.ts`), digest banner state, and message merge |
| <../Domain Spec/Client Infra.md> | Owns socket singleton, reconnect backoff, and debounced `channel:join` rejoin |
## Current state
Disconnect/degraded strip with recovery action → backoff or manual reconnect → seq-based gap fetch → deduped merge → timed digest → resume render matches the area docs.
## Alignment notes
- 2026-11-18 Audit HIGH-1: reconnect gap replay now projects `run.status_changed` into the jobs slice for ALL channels of the active workspace via the shared projection `projectJobStatusEvent` (`job-projection.ts`) — live ingestion and replay both build `jobRow` through it, so a reconnect can no longer leave stale rows (e.g. stuck "resumable") that the `crowdos_jobs_by_run` mirror would rehydrate on boot. Digest + message replay remain active-channel-only; `emitChannelJoinDebounced` stays active-channel-only.
- 2026-10-04 Phase E: `flushOutbox` runs after gap replay on reconnect (replayed history lands first; fresh connects flush too so restart-queued rows never wait a full disconnect cycle) (`crowd-os-store.ts:964-970`); outbox rows emit via the existing `user:message` transport in `queuedAt` order, idempotent by entry id, emit failure marks the row `failed` (never silent loss). Composer keeps its text (will-send copy). Honest pending marker: no unread divider is rendered on reconnect (store keeps no last-read anchor — see Message rendering). Offline `queueSend` entry point lives in `MainChatArea.tsx:562-576`.
- Stage 3 P0 hardening: on cold boot (`fetchWorkspaces`) and every socket `connect`/reconnect (`onConnect`), the store now invokes `hydratePendingApprovals(activeWs)` (`GET /api/approvals?status=pending`) alongside `hydrateRuns(activeWs)` so pending approval prompts never disappear across reloads or disconnects.
## User Decision:

## Target Contract
> Status: Target. Flow-scoped view. Authority stays in linked area and domain docs.
* Gap replay stays REST-based via /api/events/recent?afterSeq, never socket backlog. wasDisconnected gates gap-fetch: first connect only rejoins, post-drop replays — across every channel of the active workspace, each from its own persisted seq cursor.
* Reconnect replay projects run.status_changed into the jobs slice for every active-workspace channel through ONE shared projection (`projectJobStatusEvent`); non-active channels get jobs projection only — no messages, no digest, no join.
* Digest banner stays summary-only with message:new merged separately. Banner auto-clear never loses data.
* Digest covers run status plus message:new; presence, approvals, artifacts have an explicit replay-or-live contract. Silent gap loss is forbidden.
* reconnectDigest persists across reload or is explicitly in-memory-only with a documented loss window.
* Empty-gap reconnect has an explicit silent-resume contract. Channel-switch gap-fetch stays. Authority: Stores, Client Infra area docs.
* The persistent degraded-state strip always exposes one context-appropriate recovery action: retry for connectivity loss, settings for database-degraded local mode. Actionless persistent warnings are forbidden. Authority: Workspace Shell area doc.
## Open gaps
- Digest covers only run status + `message:new`; other gap event types (presence, approvals, artifacts) replay through live handlers or not at all — unverified which survive a gap.
- `reconnectDigest` is in-memory only; a reload during an outage loses the banner despite the storage taxonomy reserving it.
- Empty-gap reconnects (no missed events) show no confirmation — silent resume is by design but unverified as intent.
- **Single cursor across two seq spaces (server-side limitation).** The store keeps one `channelSeq` per channel (`crowd-os-store.ts:571-579`) fed by both the message `sequenceNumber` (channel-switch refetch, `crowd-os-store.ts:2476-2477`) and the event `seq` (gap results, `crowd-os-store.ts:601`). Because every message emits a logged `message:new`, the event space advances at least as fast as the message space, so a message-derived cursor under-selects and replay over-delivers (deduped by id). It is not symmetric: `persistSeq` never lowers a cursor, so an event-derived value cannot be pulled back by a later message-space head. Fixing this needs a per-space cursor pair in the store (client) or one shared ordering (server) — not a backend-only change.
- A message persisted without a broker (seed, backfill, or the explicit `db`/`tx` append path) emits no event and therefore leaves no entry in the log; the reconnect gap cannot see it. The channel-switch message refetch is what recovers those rows.
- The log has no retention, so a very long disconnect replays an unbounded tail; the store's `limit=100` per call bounds a single response but the flow has no loop that pages through a longer gap.
