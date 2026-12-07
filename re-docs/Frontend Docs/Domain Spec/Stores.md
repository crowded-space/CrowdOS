# Stores

## Purpose

Own all client state in two Zustand stores plus pagination helpers, seed data, and shared types: one god-store (`crowdOsStore`) for workspace/chat/roster/modules/UI, one tiny store (`screenLockStore`) for the lock veil, with localStorage mirrors for restart survival.

## Feature Scope

In-scope: state slices and actions, socket→state ingestion (streaming, presence, approvals, artifacts, budgets, delegation), keyset pagination helpers, localStorage persistence/caps, seed/demo data, shared client types.

Non-goals (other areas): component rendering (each UI doc), lock/unlock UX (LockScreen), app boot/shell/API/socket wiring (Client Infra), server behavior behind the REST/socket contracts.

## Expect

- `[Observed]` `useCrowdOSStore` (`stores/crowd-os-store.ts`) composes modular domain slices under `stores/slices/` (`store-types.ts`, `stream-slice.ts`, `messages-slice.ts`, `runs-slice.ts`, `approvals-slice.ts`, `workspace-slice.ts`) while preserving the full `CrowdOSState` external selector surface and type exports.
- `[Observed]` Streaming chunks coalesce to ≤32 ms cadence (`requestAnimationFrame` when available); `streamParsers` in `stream-slice.ts` are keyed by `${channelId}:${runId || agentId}` and retain background channel buffers & working tool cards across channel switches (`stashChannelStreams` / `materializeChannelStreams`). `message:stream` skips legacy `<call_tool>` scanning when native `tool:start` is active, tags `streamTurnId` for stable React keys across `stream-*` → `message:new`, and `tool:output_delta` coalesces rolling live stdout/stderr tails (32KB cap) onto working `tool_execution` messages.
- `[Observed]` `mapBackendMessages` (`store-types.ts`) hydrates both server-merged `tool_execution` cards and raw persisted `toolCalls[]` rows from `/api/channels/:id/messages` so tool cards survive reload. `projectJobStatusEvent` (`job-projection.ts`) projects real `tokens`, `promptTokens`, `cost`, `contextPct`, and `rolledBackFrom` when present (leaving absent fields `null`), and `lastResolvedRuntimeByChannel` tracks the latest resolved runtime and rollback source per channel.
- `[Observed]` LocalStorage init uses guarded JSON parsing (`safeParseJson`) so corrupt keys fall back cleanly instead of throwing during store creation, and `registerStreamSlice` returns a complete `dispose()` invoked on Vite HMR dispose that clears timers and unsubscribes all registered socket listeners.
- `[Observed]` `runtime:snapshot` applies overrides always but replaces the agent roster only on workspaceId match; untagged snapshots never clobber the roster (`crowd-os-store.ts:1201-1262`).
  - `[Observed]` `runtime:snapshot` applies overrides always but replaces the agent roster only on workspaceId match; untagged snapshots never clobber the roster (`crowd-os-store.ts:1201-1262`).
  - `[Observed]` B4 browser panel slice: `browserFrameByWorkspace: Record<workspaceId, { dataUrl; ts }>` keeps ONLY the latest frame per workspace (replacement is the buffer cap) and `browserStateByWorkspace: Record<workspaceId, { open; url; title }>` stores the change-only socket state; `startBrowserWatch(workspaceId?)`/`stopBrowserWatch(workspaceId?)` emit `browser:subscribe`/`browser:unsubscribe` for the given workspace, else the active one, and are tied to `BrowserPanel` mount; the panel pins its effect-run workspace id so cleanup unsubscribes the workspace it actually subscribed, not a newer active one.
  - `[Observed]` Phase D jobs slice: `jobsByRun: Record<runId, jobRow>` (`jobRow { runId; channelId; agentIds; runtime; status; step?; elapsedMs?; tokens?; cost?; firstSeenAt; updatedAt; workspaceId?; agentNames?; channelName? }`) is projected through `projectJobStatusEvent` (`job-projection.ts`) by live `run.status_changed` (guarded by `isForeignWorkspacePayload`) and reconnect gap replay (`fetchGapAndDigest`, using per-event `createdAt`), and reconciled with server truth (`GET /api/runs` via `hydrateRuns` using `projectServerRunRow`) on `fetchWorkspaces` and socket `connect`. `clearTenantSlices` clears `jobsByRun`, `runRuntimeByRun`, `approvalRequests`, and `inboxDeferred` on workspace switch/leave. `crowdos_jobs_by_run` is workspace-scoped, included in `CURSOR_KEYS`, and persisted via `safeSet` (cap 200). `stopRun(runId)` calls `cancelRun`; `retryRun(runId)` calls `POST /api/runs/:id/resume`, treats `delivery === 'failed'` as an error, and on 400 reconciles against `GET /api/runs/:id` (updating status or evicting 404/403 stale rows).
  - `[Observed]` Phase D inbox: `inboxDeferred: Record<approvalId, true>` + `deferLater`/`undeferInbox` (local-only Later flag — no server defer endpoint exists; deferred ids hide from Pending but stay listed under Later); `inboxItems()` is a DERIVED projector (not a stored slice) over live `approvalRequests` (pending only) + two failure sources (message failures carrying `turnStatus` failed/cancelled — the server never sets that field — and failed runs projected from `jobsByRun` through `jobFailureItems` in `inbox-projection.ts`, deduped by `runId`; cancelled/resumable/orphaned runs never become failures) + channels with `hasMention` set, honoring `inboxDeferred`. The inbox Retry action is enabled only when the linked run's projected status is `resumable` — the same gate as the Jobs panel, because `POST /api/runs/:id/resume` rejects every other state. Deep-link targets are channel-only via `setActiveChannel`; run/inbox targets arrive via `deep-link.ts`, never invented. 2026-11-18 audit HIGH-3: failures now derive from message-level cancellations AND failed runs projected from `jobsByRun`, with Retry gated on the linked run actually being resumable.
  - `[Observed]` Renderer run-completion notifications honor the structured `isChannelMuted` map (same localStorage source, never raw reads at call sites) with permission gating + background-only rule; the web `Notification` click routes to `applyDeepLink({ channelId, runId })` best-effort. DND is the mute map; no invented DND store. 2026-11-18 audit LOW-9: the notification body names the channel via the pure `resolveChannelLabel` helper (`channel-label.ts`, top-level + categorized workspace traversal), falling back to `#unknown` for a stale/deleted channel instead of a raw channel UUID; mute/background gating, the click deep-link, and the title are unchanged.
- `[Observed]` 2026-10-04 Phase E composer slice: `draftByChannel`, `outbox`, and `appliesTo`/`setAppliesTo` live in `crowd-os-store.ts`; per Decision D3 (Option B), the unwired `"Applies to: Current run | Next turn"` UI toggle is hidden in `MainChatArea.tsx` until Stage 6 wires server-side mid-run steering.
- `[Observed]` Stage 3 P0 integrity: `message:new` ignores internal tool-result rows (`toolCalls?.length > 0` or `🛠️ [Tool Result:`) when buffering `pendingMonologueBuffers`, appends multi-step reasoning thoughts (`\n\n`), and merges `{ ...msg.metadata, monologue }` on final agent messages so `runId`, `runtimeType`, and `rolledBackFrom` are never wiped. `hydratePendingApprovals` (`apiClient.listPendingApprovals` → `GET /api/approvals?status=pending`) runs alongside `hydrateRuns` on cold boot (`fetchWorkspaces`) and socket `connect`/reconnect.
- `[Observed]` Channel switches clear unread/mention badges, persist the channel, push history, rejoin the socket room, and refetch messages + gap digest (`crowd-os-store.ts:2414-2497`).
- `[Observed]` 2026-11-25 hardening (`BUG-04`/`BUG-12`/`BUG-14`/`BUG-17`): store initialization resolves `activeWorkspaceId` from `getHashWorkspaceId() || storedWorkspaceId || null` — when `crowdos_active_workspace` is `null` and the URL hash names no workspace, `activeWorkspaceId` stays `null` (no fallback to `defaultWorkspaces[0]` and no initial `#crowdos/ch-admin-general` push), stopping Portal flash and Leave-reload re-entry. `fetchWorkspaces` coalesces concurrent in-flight calls per target workspace id, tracks `fetchSucceeded` around `apiClient.getWorkspaces()` so `429`/network errors never wipe cached `workspaces`, and restores hash channels via `setActiveChannel` message hydration. `fetchGapAndDigest` sends `x-workspace-id`, `x-pin` (`getActivePin() || getPin()`), and `x-api-key` (`getActiveApiKey()`), reads `payload?.status ?? payload?.to` in digest counters, and `connect` fires `emitChannelJoinDebounced(activeCh)` immediately while running `jobsOnly` gap replays concurrently via `Promise.allSettled`. `crowd-os-store.ts` registers its deep-link applier via `registerDeepLinkHandler` (`src/config/deep-link.ts`), breaking the store↔deep-link dynamic import cycle.
- `[Inferred]` Selectors (not the store) carry the render-performance burden — nothing in the store memoizes derived data.

## Flow

1. Boot: store initializer hydrates workspaces/agents/profiles/messages/modules/mode from localStorage (with `ws-crowdos`→`crowdos` migration), resolves active channel as hash > persisted > first, and registers all socket listeners (`crowd-os-store.ts:479-567,650-1477`). 2026-10-04 Phase E adds `draftByChannel` + `outbox` mirror rehydration so per-channel drafts and queued sends survive restart (`crowd-os-store.ts:841-845`); composer/sidebar wiring for those slices lives in `MainChatArea.tsx`.
2. Refresh: `fetchWorkspaces` → roster via `apiClient.getWorkspaces()` → 5 parallel tenant GETs (30 s abort) → 401-screenlock locks, 503 marks DB-offline, any other failure clears slices + sets `workspaceError` → maps categories/channels/agents/modules/profiles → persists mirrors → reloads active channel (`crowd-os-store.ts:1708-2049`). 2026-10-22 audit §1: the probe flips `workspacesBootstrapped: true` in its `finally` (success OR failure) — `App` gates the shell on this flag because the boot step above restores `activeWorkspaceId` synchronously from localStorage, and a deleted workspace would otherwise mount the shell for one paint with a phantom id firing 503s from every panel. The invalid-active branch also clears the dead-end deep-link hash (`history.replaceState` to the bare path) so the portal is the real address after the default workspace is removed (`crowdOsStore.bootstrap.test.ts`).
3. Realtime: socket events unwrap `{payload, seq}` envelopes, persist seq per channel, and patch state (messages, presence, tools, approvals, artifacts, run status, delegation, budget, sandbox revision) (`crowd-os-store.ts:131-136,793-1477`).
4. Reconnect: `connect` after a disconnect replays the gap (`/api/events/recent?afterSeq`) for EVERY channel of the active workspace, each from its own persisted seq cursor — the active channel gets the message merge plus the "while you were away" digest banner (auto-clears ~9 s), and every channel (active included) projects `run.status_changed` into `jobsByRun`/`runRuntimeByRun` through `projectJobStatusEvent` (non-active channels run jobs-only: no messages, no digest, no join); `disconnect`/`connect_error` show offline banners (`crowd-os-store.ts` connect handler + `fetchGapAndDigest`). The endpoint serves the server's §29 event log (real events, `afterSeq` exclusive, `lastSeq` = returned tail or head; `events: []` when caught up) — the store's handling is unchanged and the cursor contract it reads (`{ seq, type, agentId?, payload, createdAt }` + `lastSeq` + `channelId`) is preserved exactly.
5. Paginate: `loadOlderMessages` uses the per-channel keyset cursor (`before=timestamp;seq`) and prepends deduped pages; `cursor: null` means exhausted (`crowd-os-store.ts:2500-2527`, `message-pagination.ts:17-34`).
6. Send/cancel/retry: `addMessage`/`editResend`/`regenerate` emit `user:message`; `cancelRun` emits `user:cancel` with a 5 s optimistic `cancellingByAgent` flag; `retryRun`/`decideApproval`/`applyDiff`/`revertDiff` go through `apiClient` (`crowd-os-store.ts:1532-1565,3367-3430`). `cancelRun(channelId, agentId?, runId?)` carries an optional third `runId` in the payload and `stopRun(runId)` threads the job's run id through it (2026-11-18 audit HIGH-2), so the server-side abort is run-scoped and Stop on a jobs card cannot kill unrelated runs sharing the channel.

## Current Implementation

| Piece | Role |
|---|---|
| `stores/crowd-os-store.ts` (~550 lines) | Store composer assembling the 5 domain slices + catalog/agents/modules/UI/budget actions + deep-link registration + HMR dispose |
| `stores/slices/store-types.ts` | Shared `CrowdOSState`, domain row types (`jobRow`, `resolvedRuntimeInfo`, `ApprovalRequest`, `ArtifactRow`, `draftRow`, `outboxEntry`), guarded storage helpers, and `mapBackendMessages` (`toolCalls[]` hydration) |
| `stores/slices/stream-slice.ts` | Realtime socket ingestion (`registerStreamSocketHandlers`), `${channelId}:${runId || agentId}` `streamParsers` with background retention, `tool:output_delta` live tail coalescing, and full `dispose()` |
| `stores/slices/messages-slice.ts` | Messages, keyset pagination, `setActiveChannel` (stashes/materializes live streams + hydrates `toolCalls`), mode/pin, drafts, outbox, edit/regenerate |
| `stores/slices/runs-slice.ts` | `jobsByRun`, `runRuntimeByRun`, `lastResolvedRuntimeByChannel`, `cancelRun`/`stopRun`/`retryRun`, `hydrateRuns`, and diff/artifact mutations |
| `stores/slices/approvals-slice.ts` | `approvalRequests`, `inboxDeferred`, `decideApproval`, `hydratePendingApprovals`, `inboxItems`, and approval/artifact socket handlers |
| `stores/slices/workspace-slice.ts` | Workspaces roster/tenant fetch, enter/leave/clearTenantSlices, DB sync actions, and category/channel CRUD/reorder |
| `stores/screen-lock-store.ts` (73 lines) | `locked`/`lastActivity` + lock/unlock; delegates PIN to `pin.ts`, refetch to `crowdOsStore` |
| `stores/message-pagination.ts` (56 lines) | `PageCursor`, `encodeBeforeParam`, `parseMessagesEnvelope`, `prependOlderMessages`, `capMessagesMirror` |
| `stores/initial-data.ts` | Seed data: 5 tools, 4 roles, 3 model profiles, 4 instruction + 2 model + 2 toolkit modules, 5 agents, default workspace, 1 system message |
| `types/crowd-os.ts` | `Agent`, `Message` (+`DelegationInfo`, `ToolExecution`, turn steps), `Channel`, `Category`, `Workspace`, 5 module types, `RuntimeOverride`, `Tool`, `Role`, `ComposerMode` + `COMPOSER_MODE_META` |

## Props & Store

No props (stores, not components). `CrowdOSState` (`crowd-os-store.ts:279-475`) groups: data slices, budget telemetry, selection/UI (sidebars, modals, tabs), search, composer mode (`selectedMode`/`isPinned`/`modeByChannel`, persisted only when pinned), async flags (`isFetching/Creating/Updating`, `isDatabaseOffline`, `workspaceError`, `workspacesBootstrapped` — first-registry-probe gate the shell mounts behind), pagination (`channelCursors`, `isLoadingOlder`), realtime (`channelSeq`, `reconnectDigest`, `cancellingByAgent`, mute helper), approvals (`approvalRequests`), diffs (`artifactsByRun`). `ScreenLockState`: `locked`, `lastActivity`, `touchActivity`, `setLocked`, `lock`, `unlockWithPin`.

## Relations

- Parents: every feature component selects from these stores (e.g. `App` uses `useShallow` for 6 fields, `App.tsx:36-44`).
- Children: none.
- sibling/helper imports: `socket` + `emitChannelJoin` (`config/socket`), `stripToolCalls` (`@community-agent/shared`), pagination helpers, `apiClient`/`setActiveWorkspaceId` (`api/client`), `screenLockStore` (cycle: screen-lock store also imports `crowdOsStore` for unlock refetch).
- REST: roster/budget/categories/channels/agents/modules/profiles via mixed `apiClient` + bare `fetch` with hardcoded `BACKEND_URL = ''` (relative URLs); PIN on bare calls depends on the global fetch patch (Client Infra).
- Socket subscribes: `connect`, `disconnect`, `connect_error`, `message:new`, `message:stream`, `tool:start`, `tool:output_delta`, `tool:complete`, `agent:status/thinking/paused/resumed`, `workspace:sync`, `budget:exceeded/warning`, `delegation:start/completed`, `escalation:created`, `strike:initiated`, `sandbox:updated`, `approval.requested/decided`, `artifact.created/updated`, `diff.created`, `browser:frame/state`, `run.status_changed`.

## Emits-Listens

- Socket sent: `channel:join` (debounced helper), `user:message` (send/edit/regenerate), `user:cancel`.
- Socket received: all events listed above; envelope unwrapped (`unwrapEnvelope`), foreign-workspace payloads dropped (only when the server tags `workspaceId`), seq persisted per channel.
- Store actions emitted outward: `incrementFilesystemRevision` (sandbox updates), `reconnectDigest` banners, `Notification` API on background run completion (permission-gated, mute-aware, `crowd-os-store.ts:1452-1466`).

## Owns

In-store: all slices above + module-level (outside React) mutable buffers: `streamParsers`, `pendingMonologueBuffers`, `pendingStreamMeta`, `activeToolMessageIds`, `lastTurnFinishedAt`, join/seq timers, `wasDisconnected`. localStorage keys: `crowdos_workspaces/agents/messages/model_profiles/instruction_modules/model_modules/toolkit_modules/constraints_modules/capabilities_modules`, `crowdos_active_workspace/channel`, `crowdos_selected_mode/is_pinned`, `crowdos_seq_cursors`, `crowdos_mute_*`/`crowdos_muted_channels`, `crowdos_drafts` (debounced write-through per-channel draft cache), `crowdos_outbox` (synchronous write-through queued-send cache), `crowdos_jobs_by_run` (cap 200 resumable run rows). `crowdos_palette_recent` (cap 10 verb ids, recent-first ordering) is owned by `modals/palette-verbs.ts`, not the store.

## Flags

`DEMO_FALLBACK` (`crowd-os-store.ts:16-29`): `VITE_DEMO_FALLBACK` → `process.env.DEMO_FALLBACK` → default `false`. Off = honest errors + cleared slices; on = silently keep seeded demo data on outage. No other toggles.

## Decisions

- `[Observed]` One god-store instead of per-domain stores — every socket event and every CRUD action lives in `crowd-os-store.ts`.
- `[Observed]` Tenant isolation by wiping: any failed/partial refresh clears slices rather than merging, so stale foreign rows cannot survive (`crowd-os-store.ts:1826-1838,2028-2033`).
- `[Observed]` Roster is tenant-REST-owned; `runtime:snapshot` needs a workspaceId match to touch it, while overrides flow freely (`crowd-os-store.ts:1212-1235`).
- `[Observed]` Local-only mutations with no backend: roles, tool toggles/usage, runtime overrides — never persisted beyond memory.
- `[Observed]` Socket rooms keyed by bare channel id with a client-side foreign-workspace drop; proper per-workspace namespacing deferred in-code (`crowd-os-store.ts:138-149`).
- `[Observed]` Streaming correctness guards: late chunks within 2 s of turn end are dropped; per-agent monologue buffered then attached once (`crowd-os-store.ts:811-834,884-888`).

## User Decision:

## Architectural Standard (Target)
> Status: Target. Tenant-wipe isolation plus streaming guards stay; god-store size, hydration safety, HTTP unity, and storage guards are the gaps.
Tenant isolation by wiping on failed or partial refresh stays. Stale foreign rows never survive a workspace switch.
Roster stays tenant-REST-owned with workspaceId-matched snapshot replacement. Overrides flow freely by contract.
LocalStorage mirrors MUST hydrate safely: try-catch parse with schema version plus fallback to empty, never throw during store creation. Corrupt values reset that key with a logged metric.
HMR cleanup MUST cover every subscribed event including agent:spawned, delegation, runtime:snapshot, approval, artifact, run.status_changed, governance. Duplicate handlers after reload are forbidden.
Socket listeners plus streaming buffers MUST NOT live as import side effects with module-level mutable state outside the store. Registration is explicit with disposal.
Prune timers MUST be cleared on dispose. Never-cleared intervals are forbidden.
crowdOsStore to screenLockStore import cycle MUST be broken via events or a shared session module. Direct store-to-store import cycles are forbidden.
All HTTP MUST go through apiClient with x-workspace-id plus PIN headers. Bare-fetch tenant paths alongside apiClient are forbidden.
All store writes MUST use desktop-storage safe helpers with quota guard. Raw localStorage writes alongside an unused quota module are forbidden.
reconnectDigest MUST persist across reload or be explicitly in-memory-only with a documented loss window.
Workspace mutations MUST use PIN-aware apiClient with tenant headers. Bare-fetch mutations are forbidden.
Notifications MUST honor the structured isChannelMuted map, not a raw localStorage check.
  Notifications MUST honor the structured isChannelMuted map, not a raw localStorage check.
  Tray runningCount/pendingApprovals have no live renderer-to-main path: `main/index.ts` constructs the tray with `0/0` and the template renders the idle/disabled form — honest gap, never fake counts. `getRunningCount` exists as an injected dep hook for a future live feed.
Seed timestamps MUST be fixed constants, never import-time Date. Session-relative createdAt is forbidden.
## Failure + Resume

- Roster fetch throws → honest `workspaceError` + cleared slices (fallback off) or silent demo data (fallback on).
- Tenant 401-screenlock → lock + clear; tenant 503 → `isDatabaseOffline` + message, shell stays (no portal bounce); other non-OK → clear + `workspaceError` with 30 s abort bounding hangs.
- Dual-boot (2026-09-18): only categories/channels/agents can fail the tenant refresh — module/profile catalogs degrade to empty (local mode has no catalog tier); `dbSyncStatus` (`GET db-sync`) is advisory and never breaks the shell; `resolveDbConflict`/`syncNow`/`rebuildRag` set `isSyncing` + `workspaceError` and rethrow.
- Message fetch on channel switch fails → warn + keep previous messages (`crowd-os-store.ts:2479-2481`).
- Agent/module/profile mutations set `workspaceError` and rethrow (callers toast); model-profile CRUD uniquely falls back to local mock data on transport failure.
- Surface transitions clear `workspaceError` (2026-10-22 audit §3): `leaveWorkspace` (→ portal) and `enterWorkspace` (→ workspace) start a fresh surface, so a stale workspace-scoped mutation error cannot render in the portal's pristine NEW WORKSPACE form (regression `crowd-os-store.surface-error.test.ts`). The screenlock probe still records its verdict in `workspaceError` before `lock()` — that path is not a surface transition and keeps its error.
- Reconnect: gap-fetch + digest banner; offline banners auto-clear on next successful join path.
- `cancelRun` flag self-clears after 5 s even with no server ack; `run.status_changed: cancelled` converts buffered stream into a `cancelled` message.
- HMR disposes only a subset of socket listeners (`crowd-os-store.ts:675-680`); newer events re-register duplicates on hot reload.

## Gaps

- Remaining store hygiene gaps: (a) store↔screen-lock-store import cycle (`workspace-slice.ts` imports `screenLockStore`, which imports `crowdOsStore`); (b) mixed HTTP plumbing (`fetch` with `buildStoreAuthHeaders` alongside `apiClient`). (Resolved in Stage 6B: monolithic 4.8k-line file decomposed into 5 slices under `stores/slices/`, guarded JSON hydration via `safeParseJson`, full socket/timer HMR cleanup in `stream-slice.ts:dispose`.)
- Mixed HTTP plumbing: tenant fetch uses bare `fetch` (PIN via global monkey-patch) while roster/approvals/artifacts use `apiClient`; `BACKEND_URL = ''` is duplicated in both files.
- `apiClient.setActivePin` is never called anywhere observed, so `apiClient`'s own `x-pin` header path is permanently empty — PIN delivery depends entirely on the `pin.ts` fetch patch.
- `reconnectDigest` is in-memory only (no survival across reload despite the storage taxonomy reserving it).
- One `channelSeq` cursor per channel is fed from two server seq spaces (message `sequenceNumber` via the channel-switch refetch, event `seq` via gap results) while `persistSeq` only ever raises it. Message-derived cursors under-select and replay over-delivers (deduped by id), but an event-derived cursor cannot be pulled back — a per-space cursor pair is the fix. The server side of this is recorded in Events → Gaps and Reconnect digest flow → Open gaps.
- `desktop-storage.ts` (`safeSet` quota-guard) has no observed importers — the store writes raw `localStorage` directly.
- `updateWorkspace`/`deleteWorkspace`/`createWorkspace` use bare `fetch` without PIN-aware `apiClient` and without `x-workspace-id`.
- Desktop notifications ignore `isChannelMuted`'s structured map in favor of the raw localStorage check only.
- Seed data timestamps are generated at import time (`new Date()`), so "createdAt" values are session-relative, not stable.
