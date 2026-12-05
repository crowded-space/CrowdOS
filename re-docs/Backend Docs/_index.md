# re-docs index

Map only. Truth lives in gates + their doc. Statuses:
`ok` done · `draft` writing · `migrate` ⚠ doc uses kebab, code rename pending — agents: do not rename code inside feature work, codemod later · `uncovered` ⚠ no gate yet, future work.

| Domain | Gate (code) | Doc | Status |
|---|---|---|---|
| Agents | `Agents/agent-gate.ts` | `Agents.md` | draft |
| Approvals | `Approvals/approval-gate.ts` | `Approvals.md` | draft |
| Artifacts | `Artifacts/artifacts-gate.ts` | `Artifacts.md` | draft |
| Browser | `Browser/browser-gate.ts` | `Browser.md` | draft |
| Channels | `Channels/channel-gate.ts` | `Channels.md` | draft |
| ChannelMounts | `ChannelMounts/channel-mount-gate.ts` | `ChannelMounts.md` | draft |
| Capabilities | `Capabilities/capabilities-gate.ts` | `Capabilities.md` | draft |
| EventBroker | `EventBroker/event-broker-gate.ts` | `EventBroker.md` | draft |
| Events | `Events/events-gate.ts` | `Events.md` | draft |
| Memories | `Memories/memories-gate.ts` | `Memories.md` | draft |
| Messages | `Messages/message-gate.ts` | `Messages.md` | draft |
| Modules | `Modules/module-gate.ts` | `Modules.md` | draft |
| Observability | `Observability/observability-gate.ts` | `Observability.md` | draft |
| Queue | `Queue/queue-gate.ts` | `Queue.md` | draft |
| Runs | `Runs/runs-gate.ts` | `Runs.md` | draft |
| State | `State/state-gate.ts` | `State.md` | draft |
| Runtime | `Runtime/runtime-gate.ts` | `Runtime.md` | draft |
| Runtime/Context | `Runtime/context-gate.ts` | `Runtime/Context.md` | draft |
| SearchProviders | `SearchProviders/search-provider-gate.ts` | `SearchProviders.md` | draft |
| Skills | `Skills/skills-gate.ts` | `Skills.md` | draft |
| Swarm | `Swarm/swarm-gate.ts` | `Swarm.md` | draft |
| Threads | `Threads/thread-gate.ts` | `Threads.md` | draft |
| Tools | `Tools/tools-gate.ts` | `Tools.md` | draft |
| Filesystem | `Filesystem/filesystem-gate.ts` | `Filesystem.md` | draft |
| Workspace | `Workspace/workspace-gate.ts` | `Workspace.md` | draft |
| Auth/Pin | `Shared/auth/pin-gate.ts` ⚠ | `Auth/Pin.md` | migrate |
| Desktop | `packages/desktop/desktop-gate.ts` | — | uncovered |
| Client | — | — | uncovered |
| Routes | — | — | uncovered |

Rule: gate added/renamed → same task updates this table. ⚠ rows: docs-only kebab for now; code renames via later codemod, never inside feature work.

## Target Contract
> Status: Target. This index is a map only. Truth lives in gates plus their domain docs. Every domain doc carries an Architectural Standard (Target) section; this table tracks doc completeness (draft, migrate, uncovered), never target conformance.
* Gate added or renamed → same task updates this table plus the domain doc standard if the shape changes.
* Target changes → same-task updates to linked feature and flow docs plus their Target Contract sections.
