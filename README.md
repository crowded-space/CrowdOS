<p align="center">
  <img src="./assets/banner-horizontal.svg" alt="Crowd OS — Intelligence · Coordination · Impact" width="100%" />
</p>

# CrowdOS

> **Intelligence emerges through coordination.**

CrowdOS is a local-first, provider-agnostic workspace and orchestration runtime for multi-agent systems. Rather than wrapping a single chat model or wiring static YAML pipelines, CrowdOS provides an operational environment that coordinates specialist agents across models, providers, tools, and real local repositories.

---

## Why CrowdOS Exists

Most multi-agent frameworks are graph-heavy, CLI-bound, and developer-only.

CrowdOS takes a **social-native** approach inspired by community workspaces like Discord: structure is meant to be seen and navigated. You organize specialists across workspaces, categories, channels, mentions, permissions, and bounded delegation chains instead of maintaining brittle orchestration graphs by hand.

---

## Core Concepts

### Workspace-First Isolation

The **Workspace** is the primary operational boundary. Categories organize Channels; Channels are session boundaries holding shared history, runtime selection, the active agent, and filesystem mount scope. Every Workspace is strictly isolated: same-named agents in different Workspaces are independent instances with separate memory, configuration, and mounts.

```text
CrowdOS
└── Workspace
    ├── Categories
    │   └── Channels / Sessions
    │       ├── Shared History & Event Log
    │       ├── Runtime Selector (Auto / Pinned)
    │       ├── Active Agent
    │       └── Filesystem Mount Scope
    ├── Agent Roster
    │   └── Agent Instances
    │       └── Private Agent Memory
    └── Workspace Configuration
```

### Session History vs. Private Agent Memory

- **Channel History** belongs to the channel session.
- **Agent Memory** is private to each agent instance (managed via memory tools). One agent can participate across multiple channels without leaking another session's transcript.
- Agents can narrow or restore context focus with `lock_in` / `lock_out` without splitting the channel.
- Multiple mentions (`@Raven @Crow @Owl`) execute **serially** in shared context for direct comparison — a multi-mention is never a swarm.

### Local-First Persistence & Two-Zone Filesystem

CrowdOS separates runtime state from user code:

- **Zone A (Workspace State):** Local filesystem (`sandbox/` by default) is the source of truth — JSON/JSONL for state and per-channel event logs, Markdown for skills and instructions.
- **Zone B (Mounted Repositories):** Mount real local repositories directly instead of syncing into a virtual copy. Mount inheritance follows **Workspace → Category → Channel Override**, where each override **replaces** rather than merges.

No external database or message broker is required to run CrowdOS. PostgreSQL/pgvector (history replica, run/approval ledger, hybrid semantic RAG) and Redis (BullMQ workers, cross-process coordination, shared HTTP rate limits) are strictly optional.

---

## Agent Hierarchy

CrowdOS separates **authority level (`L0–L3`)** from thematic **label (`Raven` / `Crow`)**. Authority always comes from the level, never the name.

| Tier | Label | Role | Scope | Memory | Orchestrates |
|------|-------|------|-------|--------|--------------|
| **L0** | Raven | Personal Assistant | Whole Workspace | Private | Yes |
| **L1** | Raven | Specialist | Defined domain | Private | Via L2 |
| **L2** | Crow | Sub-Specialist | Bounded task | Private | Yes (Swarm) |
| **L3** | Crow | Worker | Single narrow subtask | Stateless | No |

- **Raven (`L0–L1`)** — deliberate reasoning, architecture, judgment, and deep analysis.
- **Crow (`L2–L3`)** — bounded decomposition and parallel execution. **L3 workers are strictly stateless**: private memory writes (`remember`) are blocked at the tool executor, and no worker is ever silently invented when an eligible L3 is unavailable.
- **Owl (Librarian)** — workspace-level indexing service rather than a conversational tier.

---

## Runtimes & Execution

Five runtimes share one uniform `RuntimeResult` contract (verified by a conformance test suite), unified tool authorization, capability deferral, cancellation semantics, and real token/cost accounting. **`Auto`** is the Interpreter → Router selection path that picks among them:

1. **Conversational** — low-cost, low-latency chat and brainstorming with minimal tool surface.
2. **Agentic** — ReAct-style iterative tool execution with dynamic capability discovery and live stdout/stderr streaming.
3. **Coding** — repository editing built on an in-repo forked coding engine (`@crowdspace/pi-core`), full filesystem tool surface, and diff-oriented artifact output.
4. **Research** — multi-step investigation with web search providers, evidence bundles, and cited synthesis.
5. **Swarm** — DAG decomposition delegated to stateless L3 workers under bounded concurrency and timeouts, followed by aggregation and verification.

**Shipped safety defaults:**
- `RESEARCH_V1` and `SWARM_V1` default to `false`; requests for Research or Swarm roll back to `Agentic` and visibly report `rolledBackFrom` in structured routing logs and the UI.
- `APPROVALS_ENABLED` defaults to `false` (ASK-class commands fail closed as DENY); set `APPROVALS_ENABLED=true` to enable interactive approve/deny pause-and-resume with reusable per-requester grants.

### Providers

Five provider adapters ship in [`packages/server/src/Runtime/providers/`](packages/server/src/Runtime/providers/): `google`, `openai` (Chat Completions + Responses API), `anthropic`, `ollama`, and `custom` — with tiered model routing, prompt caching, and real cost accounting.

---

## Architecture & Stack

| Package | Role | Key Technologies |
|---------|------|------------------|
| [`packages/client`](packages/client) (`@crowdspace/client`) | Web UI | React 19, Vite, TailwindCSS v4, Zustand, Socket.IO (`:22077`) |
| [`packages/server`](packages/server) (`@crowdspace/server`) | API, Socket & Worker | Node.js 22, Fastify 5, TypeScript, Drizzle ORM, Socket.IO, BullMQ 6 (`:12077`) |
| [`packages/pi-core`](packages/pi-core) (`@crowdspace/pi-core`) | Coding Engine | In-repo forked coding engine backing the Coding Runtime |
| [`packages/shared`](packages/shared) (`@crowdspace/shared`) | Contracts | Shared TypeScript types, runtime/mode vocabularies, event contracts |
| [`packages/desktop`](packages/desktop) (`@crowdspace/desktop`) | Desktop Shell | Electron 44 (Windows-first, loopback-only, zero-auth local shell) |

**Optional infrastructure:**
- **PostgreSQL** — optional (`DATABASE_URL` for global setup, or per-workspace `databaseUrl` in `workspaces.json`). Local files remain authoritative when unconfigured or offline.
- **Redis** — optional (`REDIS_URL`). Required only for distributed worker queues (`QUEUE_MODE=bullmq`, cross-process cancel & worker event forwarding); also shared by HTTP rate limiting when configured (failing open if unreachable).

---

## Quickstart

### Prerequisites

- **Node.js 22+** and **npm**

### Run Locally (Web)

```bash
npm install
npm run dev            # starts API (:12077), inline worker, and client (:22077)
```

No Postgres or Redis instance is needed — `QUEUE_MODE=inline` (default) runs jobs in-process on local filesystem persistence.

> **First-boot API key:** HTTP routes require API key authentication by default (`Authorization: Bearer <key>` or `X-API-Key`; `/health` stays public). On first boot the server creates one admin key and prints it **once** to stdout.

### Run Desktop Shell (Electron)

```bash
npm run dev:electron   # builds desktop shell, connects to Vite (:22077), embeds local backend
```

### Optional PostgreSQL & Configuration

Copy [`.env.example`](.env.example) to `.env` (loaded from `packages/server/.env` or repo root `.env`; sibling files are not merged). To enable optional Postgres-backed features:

```bash
# Set DATABASE_URL in .env (or configure a per-workspace databaseUrl in the UI)
npm run db:bootstrap   # pushes schema and seeds default workspace data
```

---

## Development & Verification

```bash
npm run typecheck                           # build @crowdspace/shared & pi-core, typecheck all workspaces
npm run lint                                # run workspace lint checks
npm run lint:gates                          # enforce domain facade gates, redaction, socket events & desktop boundaries
npm test                                    # run unit & integration tests across all workspaces
npm run build                               # compile all workspaces
npm run dist --workspace @crowdspace/desktop # package Windows x64 Electron NSIS installer (.exe)
```

---

## Current Status & Roadmap

### Implemented
- Workspace model, Portal flow, strict tenant isolation, and Zone A / Zone B repository mount inheritance
- Five-runtime set (`Conversational`, `Agentic`, `Coding` on `@crowdspace/pi-core`, `Research`, `Swarm`), `Auto` Interpreter → Router selection, server-authoritative per-channel runtime pinning, visible rollback reporting, and contract conformance suite
- Single, pinned, and serial multi-mention routing; `lock_in` / `lock_out`; private agent memory tools; Owl (Librarian) delta indexing
- Live token and `tool:output_delta` streaming, inline run/diff/checkpoint UX, sticky approval dock, tri-state tool approval engine (`APPROVALS_ENABLED`), artifact retention sweeps (`RETENTION_DAYS`), and per-channel append-only JSONL event logging + replay
- Local-first persistence with optional Postgres dual-write/outbox sync, optional BullMQ cross-process execution/cancellation, and Windows Electron desktop shell

### Evolving
- Broader L0–L3 behavioral authority boundaries beyond Router enforcement
- `Auto` intent classification vocabulary and tiered model-routing ergonomics
- Per-subtask context slicing and data/file sharding for Swarm workers
- Global Skills triggering and hybrid pgvector semantic memory

### Roadmap (Planned)
- **MCP / Connector Mounts** and workspace variables
- **Media support** and **workspace import/export** portability
- **Conspiracy** (L0-activated multi-Raven reasoning council) and **Murder** (L0-activated Swarm gateway) — planned prestige orchestration modes, never reachable via mentions or `Auto`
- **Nitehunter** — planned complementary precision-review subsystem (not yet implemented in this codebase)

---

## Documentation

- **Product Specification:** [CrowdOS.md](CrowdOS.md)
- **Backend Domain & Flow Specs:** [re-docs/Backend Docs/_index.md](re-docs/Backend%20Docs/_index.md)
- **Frontend Domain & Flow Specs:** [re-docs/Frontend Docs/_index.md](re-docs/Frontend%20Docs/_index.md)
- **Desktop Architecture & Release Runbook:** [re-docs/Desktop Docs/_index.md](re-docs/Desktop%20Docs/_index.md) · [packages/desktop/README.md](packages/desktop/README.md)

---

## License

Licensed under the [Apache License 2.0](LICENSE).

> **Intelligence is not centralized. Intelligence is coordinated.**
