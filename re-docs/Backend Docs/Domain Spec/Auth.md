# Auth

## Purpose
SEC-1 HTTP authentication gate: strict-only default-deny API-key auth with server-resolved identity and role hierarchy. Key hashing/verification and bootstrap seeding live in the sibling `api-key-service.ts`; the local screenlock PIN is the child Auth/Pin domain, not this one.

**The gate is MOUNTED.** `create-app.ts` resolves API-key identity softly via `authGate.resolveIdentitySoft` in `onRequest` (before `registerRateLimit`) and enforces `authGate.requireAuthMounted` in `preParsing` (after `@fastify/rate-limit` and `pinGate.requirePin`), so failed `401` attempts decrement `x-ratelimit-remaining` while authenticated keys still bucket by `request.identity?.id`.

## Feature Scope
In-scope:
- Strict auth: `Authorization: Bearer` or `X-API-Key` extraction (`?api_key=` removed) with scrypt verification against non-revoked `api_keys` rows (`auth-gate.ts`, `api-key-service.ts`).
- Server-resolved identity (`request.identity`, `userId = apikey:<id>`) with spoofable client identity headers ignored (`auth-gate.ts`).
- Centralized RBAC in `requireAuthMounted` via `requiredRoleForRequest`: `GET`/`HEAD`/`OPTIONS` require `viewer`+ (except `/metrics` and `/api/metrics` → `admin`); `POST`/`PUT`/`PATCH`/`DELETE` require `operator`+ (except `/api/workspaces` mutations, `/api/workspace/database`, `/api/mcp`, `/api/tools/execute-test`, `/api/safety`, `/api/approvals/grants` → `admin`), returning `403` `Requires <role> role.`.
- Proxy-aware direct loopback trust (`isDirectLoopbackPeer` in `shared/core/loopback.ts`): trusts keyless loopback peers (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) only when no non-loopback proxy-forwarded headers (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `X-Forwarded-Host`) or external proxy-hop headers (`Via`, `CF-Connecting-IP`, `True-Client-IP`, `X-Client-IP`, `Fastly-Client-IP`, `X-Cluster-Client-IP`) are present.
- Per-IP failed-credential brute-force guard (`15` `401`s per `60_000ms` → `429 rate_limited`, resettable via `resetAuthBruteForceForTests()`).
- Role hierarchy `viewer < operator < admin` via `requireRole` and admin-only `requireAdmin` (`auth-gate.ts`).
- Bootstrap admin key seeding with once-only stdout emission (`api-key-service.ts`).
Non-goals (other domains):
- Local screenlock PIN enforcement → Auth/Pin (`pinGate.requirePin`, `pin-gate.ts`); this gate never reads PINs.
- Socket handshake identity → Sockets (`socket-auth.ts` verifies keys via this gate and exposes `isDirectLoopbackSocket` / `isLoopbackPeer` from `shared/core/loopback.ts`).
- Per-route rate limiting → Routes (`registerRateLimit` runs in `onRequest` after `resolveIdentitySoft` and before `preParsing` auth rejections).
- Host header check, CORS tightening, `onSend` security headers, and workspace tenant DB routing → `create-app.ts` / Workspace.
- Key management UI/rotation endpoints → none observed (no REST route mints or revokes keys).

## Expect
- `[Observed]` Strict mode is default-deny: every non-`OPTIONS`, non-health request without a verifiable key gets 401 `Missing or invalid API key.` (`auth-gate.ts:81-83`).
- `[Observed]` Only `/health` and `/api/health` are exempt; query-string stripping precedes the check so `/health?x=1` stays exempt (`auth-gate.ts:27-29`).
- `[Observed]` Identity is never client-declared in strict mode: `x-user-id`-style headers are ignored and overwritten from the key row (`auth-gate.ts:103-104`).
- `[Observed]` Legacy mode with no `AUTH_TOKEN`/`API_KEY` set is fully open (warns once) and trusts `x-user-id` (`auth-gate.ts:88`).
- `[Observed]` `requireRole` is hierarchy-ranked (`viewer:1 < operator:2 < admin:3`) and 403s with `Requires <minimum> role.` (`auth-gate.ts:14`, `auth-gate.ts:171-175`).
- `[Observed]` Legacy `requireRole` lets any authenticated request through (rollback parity, no role check) (`auth-gate.ts:137`).
- `[Observed]` Non-`crowd_` prefixed candidates reject without a DB round-trip (`api-key-service.ts:118`).
- `[Inferred]` `AUTH_STRICT` is snapshotted at module import while `DESKTOP_MODE` is read live — flipping strictness needs a restart, desktop bypass does not (`auth-gate.ts:18`, `auth-gate.ts:28`).

## Flow
1. Hook ordering (`create-app.ts`): `Host` header validation (`onRequest`, `403` on unknown hosts) → tenant DB routing (`onRequest`, `404 WORKSPACE_NOT_FOUND` for unregistered `x-workspace-id`) → `authGate.resolveIdentitySoft` (`onRequest`) → `registerRateLimit` (`routeOptions.onRequest`) → `pinGate.requirePin`, `authGate.requireAuthMounted`, and `localModeGuardHook` (`preParsing`). `onSend` sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.
1a. Mounted dispatch order (`requireAuthMounted`): `OPTIONS` → `/health` & `/api/health` → `isPortalDiscoveryPath` → per-IP brute-force lockout (`15` `401`s / `60_000ms` → `429 rate_limited`) → verified key (`request.identity` + `requiredRoleForRequest` RBAC) → direct loopback peer (`isDirectLoopbackPeer(request.ip, request.headers)` → `loopback-user`) → `401` (+ record failure). An explicitly presented BAD key is rejected even from direct loopback.
2. Soft identity pre-resolution (`resolveIdentitySoft`): skips exempt/portal paths and locked-out IPs, verifies a presented key once (marking an internal symbol on `request` so `requireAuthMounted` does not re-run scrypt on bad keys), and populates `request.identity` for `@fastify/rate-limit` key bucketing without emitting `401`/`403`/`429`.
3. Strict extract: `extractApiKey` reads `Authorization: Bearer` then `x-api-key` (`?api_key=` removed); `OPTIONS` and health paths return before any check.
4. Strict verify: `verifyKey` rejects non-`crowd_`-prefixed keys, selects the candidate matching `sha256(key)` `keyHint` (with concurrent fallback for legacy hint-less rows), confirms with scrypt + `timingSafeEqual`, and touches `last_used_at` best-effort (`api-key-service.ts`).
5. Centralized RBAC (`requiredRoleForRequest`): `GET`/`HEAD`/`OPTIONS` require `viewer`+ (except `/metrics` and `/api/metrics` → `admin`); mutations require `operator`+ (except `/api/workspaces`, `/api/workspace/database`, `/api/mcp`, `/api/tools/execute-test`, `/api/safety`, `/api/approvals/grants` → `admin`). Below-rank keys receive `403` `{ statusCode: 403, error: "Forbidden", message: "Requires <role> role." }`.
6. Role & admin route preHandlers: `requireRole(minimum)` and `requireAdmin` run `requireAuth` (key-strict) and check `ROLE_RANK`.
7. Socket mirror: `socket-auth.ts` verifies handshake keys via `authGate.verifyKey` (`apikey:<id>`) and exposes `isDirectLoopbackSocket(handshake)` + `isLoopbackPeer` from `shared/core/loopback.ts`.
8. Bootstrap & bind defaults: `index.ts` binds `env.HOST ?? "127.0.0.1"` and calls `seedBootstrapAdminKey`; `packages/client/vite.config.ts` binds `process.env.VITE_HOST || '127.0.0.1'` and sets `xfwd: true` on `/api` and `/socket.io` proxies.

## Current Implementation
| File | Role |
| ---- | ---- |
| `auth-gate.ts` | HTTP gate: key extraction, `resolveIdentitySoft`, `requireAuthMounted` (with brute-force guard + `requiredRoleForRequest` RBAC), `requireRole`/`requireAdmin`, `authGate` facade |
| `api-key-service.ts` | Key store + `isPortalDiscoveryPath`: scrypt hash/verify, `crowd_` minting, active-key union, create/revoke, bootstrap admin seed |
| `pin-gate.ts` | Child domain (Auth/Pin): screenlock PIN only, not part of this gate’s contract |
| `../../shared/core/loopback.ts` | §19 loopback predicates (`isLoopbackPeer`, `isDirectLoopbackPeer`) shared by REST and Sockets |
| `../../create-app.ts` | Wires `Host` check, CORS allowlist, tenant `404`/`503`, `resolveIdentitySoft`, `registerRateLimit`, `preParsing` PIN+auth, and `onSend` security headers |
| `../../auth-gate-mount.test.ts` | 9 tests: mounted behavior over `buildServer()` + REST/socket `isLoopbackPeer` parity |
| `../../auth-rbac-proxy.test.ts` | Regression suite: `X-Forwarded-For`/`Forwarded` bypass prevention, `SEC-04` DB probe auth, `SEC-02` RBAC, `401` rate-limit decrement, auth/PIN brute-force `429`, `Host` `403`, security headers, CORS tightening, `text/plain` rejection, unknown workspace `404` |

Key types/functions: `ApiKeyRecord { id, label, role }`; `ApiKeyRole` (`admin|operator|viewer`, from `db/schema.ts`); `API_KEY_PREFIX = "crowd_"`; `verifyKey`; `createApiKey`; `revokeKey`; `seedBootstrapAdminKey`; `requiredRoleForRequest`; `resolveIdentitySoft`; `resetAuthBruteForceForTests`; `ROLE_RANK`; Fastify `request.identity` declaration merge.

## Ports
- `isStrictAuth` — always `true` (strict-only; legacy flag removed).
- `requireAuth` — preHandler (strict key verification only).
- `requireAuthMounted` (`authGate.requireAuthMounted`) — global `preParsing` gate mounted in `create-app.ts` (portal discovery exemptions, per-IP brute-force `429`, API-key verify + centralized RBAC `403`, direct loopback trust).
- `resolveIdentitySoft` (`authGate.resolveIdentitySoft`) — `onRequest` soft key resolver executed before `@fastify/rate-limit` for `request.identity?.id` bucketing.
- `requiredRoleForRequest` (`authGate.requiredRoleForRequest`) — centralized `(method, path) => ApiKeyRole` RBAC helper.
- `requireRole` — factory returning a preHandler enforcing a minimum `viewer|operator|admin` rank.
- `requireAdmin` — preHandler enforcing `admin` role.
- `isPortalDiscoveryPath` (`authGate.isPortalDiscoveryPath`) — pre-key portal exemption predicate (re-exported from `api-key-service.ts`).
- `isLoopbackPeer` (`authGate.isLoopbackPeer`) — §19 raw loopback address predicate (`shared/core/loopback.ts`).
- `isDirectLoopbackPeer` (`authGate.isDirectLoopbackPeer`) — proxy-aware loopback predicate (`shared/core/loopback.ts`).
- `resetAuthBruteForceForTests` (`authGate.resetAuthBruteForceForTests`) — clears the per-IP failed-credential brute-force map in tests.
- `verifyKey` — verifies a presented key against active rows (re-exported; Sockets calls it via the gate).
- `createApiKey` — mints a key row (default `viewer`).
- `revokeKey` — revokes a key row if active.
- `seedBootstrapAdminKey` — mints the once-printed bootstrap admin when none exists.
- `authGate` — facade exposing the ports above.

## Relations
Gates this domain calls:
- None at runtime. Type-only: `ApiKeyRole` from `db/schema.ts`; `FastifyRequest/Reply` types. `auth-gate.ts` wires `verifyKey`/`createApiKey`/`revokeKey`/`seedBootstrapAdminKey` from the sibling service file into the gate (in-domain, not a gate-to-gate call).
Verified outside callers of `authGate`:
- Boot/hook: `create-app.ts:347` (`requireAuth` global hook), `index.ts:55` (`seedBootstrapAdminKey` via the gate).
- Sockets: `socket-auth.ts` (`verifyKey` via the gate).
- Route guards: `routes/approvals.ts:8` (`viewer` reads, `operator` decisions, `admin` sweep), `routes/runs.ts:7` (`operator` resume/get, `admin` compensations), `routes/tools.ts:59` + `routes/studio.ts:21` (`requireAdmin`), `routes/queue.ts:11` (`requireAdmin` failed-jobs), `routes/observability.ts:99` (conditional `requireAdmin` only when an admin token is configured; metrics routes are unguarded).
- `requireWorkspaceAccess`: no outside callers observed.
- `createApiKey`/`revokeKey` (gate ports): no REST callers observed; exercised only via socket-server tests.
Tables shared with other domains:
- `api_keys` (this domain is the sole writer; Sockets only verifies against it; no other domain writes it).

## Emits-Listens
- None observed (no broker import or emit in `auth-gate.ts` or `api-key-service.ts`).

## Owns
- `api_keys` (writes: insert on create/bootstrap, `last_used_at` touch on verify, `revoked_at` on revoke)
- `<sandboxBase>/default/vfs/.crowdos/api-keys.json` (canon 2026-09-22: operator keys are workspace-agnostic, so they live in the documented unscoped `default` folder; dual-boot: union verify across PG + file so DB-less boots stay strictly authenticated; create/revoke fall back to file; never backfilled — rotate keys while healthy)

## Mounted gate: exemptions and trust boundary

Exempt paths (the complete list — kept as small as the portal flow actually requires):
- `/health`, `/api/health` — liveness/readiness probes.
- `GET /api/workspaces` — the portal must enumerate workspaces before a key is known.
- `GET /api/workspaces/:id` — entering a workspace from the portal.
- `GET /api/workspaces/:id/screen-lock` — the lock screen must render before a key is known.

Deliberately NOT exempt: `POST /api/workspaces/database/test` (SEC-04 closed unauthenticated SSRF exemption; direct loopback still works via `isDirectLoopbackPeer`), every workspace MUTATION (`POST /api/workspaces`, `PATCH`, `DELETE`), the screen-lock WRITE endpoints, and every other API route. The desktop app reaches those through direct loopback trust; a remote caller must present an API key with the required role.

Loopback trust (mirrors the socket handshake boundary):
- Raw predicate `isLoopbackPeer`: `127.0.0.1`, `::1`, `::ffff:127.0.0.1` (`shared/core/loopback.ts`).
- Proxy-aware predicate `isDirectLoopbackPeer(address, headers)` / `isDirectLoopbackSocket(handshake)`: requires `isLoopbackPeer(address)` AND rejects non-loopback `x-forwarded-for`, `forwarded`, `x-real-ip`, `x-forwarded-host`, or external proxy-hop headers (`via`, `cf-connecting-ip`, `true-client-ip`, `x-client-ip`, `fastly-client-ip`, `x-cluster-client-ip`).
- Rationale: §19 is a single-user local-app threat model. `index.ts` defaults to `env.HOST ?? "127.0.0.1"` and Vite defaults to `process.env.VITE_HOST || '127.0.0.1'` with `xfwd: true`.
- A presented-but-invalid key fails even on direct loopback — address trust never overrides a supplied credential.
Credential channels (one credential per header):
- `Authorization` (Bearer) and `x-api-key` are API-key channels ONLY — a presented value is always
  verified as an API key (`extractApiKey`, `auth-gate.ts:62-71`), never as a screenlock PIN.
- The screenlock PIN travels on `x-pin` only (Pin domain). Sharing a header previously made this gate
  verify a PIN as an API key: it failed the `crowd_` prefix check (`api-key-service.ts:118`) and
  answered 401 `Missing or invalid API key.` on every `/api` call while a screenlock user was locked
  out of their own local app.

## Alignment notes

- 2026-09-21 mount: `requireAuth` was implemented, tested, and registered on zero routes. The gate is
  now mounted globally via `authGate.requireAuthMounted` in `create-app.ts`, with the portal exemptions
  above and loopback trust matching Sockets. `auth-gate-mount.test.ts` asserts the mounted behavior over
  the real `buildServer()` factory so it cannot silently be unmounted again, and asserts REST/socket
  predicate parity across the address list.
- 2026-09-23 credential channels: the PIN gate no longer reads `Authorization`/`x-api-key` as PIN
  candidates, and the client no longer sends `Authorization: Bearer <pin>`. The two credentials are
  now strictly partitioned (`x-pin` = PIN; `Authorization`/`x-api-key` = API key), pinned by
  `auth-pin-header.test.ts` and `packages/client/src/config/pin.test.ts`.
- 2026-09-17 dual-boot: `verifyKey` unions PG + local file rows (revoked-in-either wins); `seedBootstrapAdminKey` prints once from either tier. Local keys are a fallback tier, not synced content.
- 2026-09-20 socket loopback trust: `SOCKET_OPEN`/`DESKTOP_MODE` bypasses (removed 2026-09-14) left keyless browser/desktop sockets with `connect_error Unauthorized` and no client credential path; key-first + loopback-peer trust restores them with server-minted identity. `resolveSocketIdentity` stays credential-strict as a pure function.

## Flags
- None. `AUTH_STRICT`/`AUTH_TOKEN`/`API_KEY`/`SOCKET_OPEN`/`SWARM_LEGACY` legacy flags removed (strict-only).
- `WORKSPACE_ADMIN_TOKEN` — admin bearer for DB-mutation/metrics hardening (route-level, not gate).

## Decisions
- `[Observed]` Default-deny strict auth with server-resolved identity — compromise of a client header alone yields nothing (`auth-gate.ts:81-83`, `auth-gate.ts:103-104`).
- `[Observed]` Per-key random-salt scrypt with `timingSafeEqual` scan instead of a hash lookup — only hashes rest, at the cost of a linear verify over active keys (`api-key-service.ts:27`, `api-key-service.ts:33`).
- `[Observed]` `last_used_at` is fire-and-forget — a telemetry write failure can never fail authentication (`api-key-service.ts:78`).
- `[Observed]` Legacy mode preserved verbatim (including open-in-dev and header-trusted identity) as the rollback path (`auth-gate.ts:88`).
- `[Observed]` Bootstrap guarantees operability by minting exactly one admin when none exists and emitting it once to stdout, never persisting plaintext (`api-key-service.ts:227-232`).
- `[Observed]` Role checks are strict-only no-ops in legacy mode — rollback trades granularity for availability (`auth-gate.ts:137`).
- `[Inferred]` Health-only exemption plus `OPTIONS` passthrough keeps probes and CORS preflights working under default-deny without widening the hole (`auth-gate.ts:27-29`, `auth-gate.ts:82`).
- `[Inferred]` `requireWorkspaceAccess` is a stub extension point: it authenticates and resolves context but authorizes nothing, so routes must add their own tenant checks (`auth-gate.ts:121`).

## User Decision:

## Architectural Standard (Target)
Status: Target. Strict-only default-deny API-key auth is the standard. Legacy shared-token mode is retired.
Server-resolved identity only. No client identity header trust. Roles are viewer, operator, admin.
Query-string api_key transport is removed. Bearer and x-api-key headers only.
Socket and HTTP auth share one parity table. No socket-only open modes outside that table.
Key issuance, rotation, revocation need a documented operator path.
## Failure + Resume
- Missing/unverifiable key in strict mode → 401 `Missing or invalid API key.`; verification exceptions collapse to the same 401, never 500 (`auth-gate.ts:53`, `auth-gate.ts:71`).
- Below-rank role → 403 `Requires <minimum> role.`; non-admin in strict admin gate → 403 `Admin privileges required.` (`auth-gate.ts:171-175`, `auth-gate.ts:161`).
- Legacy bad token → 401 with token-hint message; legacy admin without a configured token → 403 `Admin access not configured.` (`auth-gate.ts:105`, `auth-gate.ts:168`).
- Already-sent replies short-circuit role/admin follow-ups via `reply.sent` (`auth-gate.ts:136`).
- Bootstrap seed failure is caught and logged at boot without aborting listen (`index.ts:54-60`).
- Resume is client-driven: present a valid key/higher-role key and retry; revoked keys never revalidate (filtered by `revokedAt IS NULL`, `api-key-service.ts:56`).

## Gaps
- `requireWorkspaceAccess` stub deleted (zero callers) — tenant authorization lives in the Workspace tenant hook, not here.
- `createApiKey`/`revokeKey` have no REST surface observed — key issuance/rotation/revocation appears test- or console-driven; operator flow is unverified.
- `seedBootstrapAdminKey` runs only in `index.ts`, not in the `create-app.ts` boot path — whether the desktop/embedded entry ever guarantees an admin key is unverified.
- `index.ts` (auth gate) vs `create-app.ts` (PIN gate) are parallel entries with different global hooks — which entry is canonical in production vs desktop/test was not resolved here.
- Sockets accepts keyless loopback handshakes (same-machine single user — REST loopback-trust parity) while HTTP stays strict-only; non-loopback keyless handshakes are still rejected. Keyed loopback clients keep their key identity and role granularity.
- Query-string `?api_key=` was removed (`extractApiKey` accepts `Authorization: Bearer` and `x-api-key` headers only), matching the PIN gate's header-only policy.
- `AUTH_STRICT` snapshot-at-import vs live `DESKTOP_MODE` means hot env flips behave inconsistently; no reload path was found.
