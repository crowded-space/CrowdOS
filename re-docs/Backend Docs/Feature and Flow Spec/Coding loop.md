# Coding loop
> Type: Flow · Status: aligned · Updated: 2026-09-12

## Intent
A coding request ends with changed files, not just changed words. This flow exists so one run opens a pi-core session over the workspace, edits files through compensated tool calls, records each change as a diff artifact, and closes with the work persisted and attributable — while clients watch file updates live.

## Architectural decision
The shape is two linked choices. First, `@crowdspace/pi-core` (`AgentSession` / `runAgentLoop`) owns the loop while `CodingRuntime` supplies the provider adapter and policy hooks: `CodingRuntime` builds a `PiModelAdapter` over the registered provider adapter (forwarding `thinkingBlocks`, `reasoningItems`, `thoughtSignature`, `parseError`, and `rawArguments`) and wires `maxSteps`, `resolveTools` (for `open_detail` lazy expansion via `expandedToolSchemas`, cleared in `finally` via `clearToolExpansions`), `transformContext` (`enforcePerIterationBudget`), `executeToolBatch` (`toolsGate.executeBatch` + `resumeContext.completedCallIds` skip + `producedArtifacts` harvesting + `persistMessage` + `touchCheckpoint`), `formatToolOutput` (8,000-char clamping), and `getSteeringMessages` (`coding-runtime.ts`) `[Observed]`. Second, there is no inline FS bypass: every `write_file` and `edit_file` executes through `Tools/fs-write-tools.ts` (`writeFileHandler`/`editFileHandler`) inside `ToolExecutor`, which validates paths, checks `abortSignal`, journals compensation via `runsGate`, writes with `{ encoding: "utf8", signal: ctx?.abortSignal }`, creates a `diff`/`file` artifact via `artifactsGate.create` (returned in `ToolResult.artifacts`), and emits `sandbox:updated` on the global broker (`fs-write-tools.ts`) `[Observed]`. Unguarded `packages/pi-core/src/coding/` and duplicate `packages/pi-core/src/agent/compaction.ts` were removed, and `packages/pi-core/src/session/compaction.ts` enforces tool-pair-safe cuts via `findSafeCompactionCutIndex`.

## How it works
1. The executor adopts/opens the run, assembles context with `allowToolCalls`, and starts the 15s heartbeat; `CodingRuntime` marks the agent working + thinking (`runtime-executor.ts`, `coding-runtime.ts`).
2. `CodingRuntime` builds the `PiModelAdapter` closure (chunk callback, abort signal, `thinkingBlocks`/`reasoningItems`/`thoughtSignature`/`parseError`/`rawArguments`) and constructs `AgentSession` with `PiToolBridge` (`toolsGate.get` schema sync, `stateless` forwarding, expanded `ToolSchema[]` adapter) and `PiEventBridge` (flush-before-`tool:start`, `runId`/`{ channelId }` room meta, populated `structuredToolCall.args` + `truncated`, `usage`/abort preservation) (`coding-runtime.ts`, `pi-tool-bridge.ts`, `pi-event-bridge.ts`).
3. `AgentSession` / `runAgentLoop` drives the loop: `resolveTools` unions base + custom + `expandedToolSchemas(packet.runId)` (empty when `allowToolCalls === false`; `clearToolExpansions` in `finally`), `transformContext` applies `enforcePerIterationBudget`, `formatToolOutput` clamps outputs >8,000 chars (`MAX_TOOL_OUTPUT_CHARS`), and `executeToolBatch` routes through `toolsGate.executeBatch` (with `resumeContext?.completedCallIds` skip and `open_memory`/`remember` arg threading).
4. Inside `ToolExecutor`, `write_file`/`edit_file` enforce skill whitelist, `fsPolicy` (`blockPaths`/`autoAllowPaths`/`requireApprovalFor`), and `Guard.validatePath`; `Tools/fs-write-tools.ts` snapshots prior content, appends `runsGate.addCompensation` (`runsGate.buildCompensationInverse`), and writes with `{ encoding: "utf8", signal: ctx?.abortSignal }`.
5. `fs-write-tools.ts` computes `beforeHash`/`afterHash`/`buildPatch` (`diff.createTwoFilesPatch` with `generateNaivePatch` fallback) and creates the `diff`/`file` artifact via `artifactsGate.create`, returning it in `ToolResult.artifacts` for `CodingRuntime` to harvest into `producedArtifacts`.
6. `fs-write-tools.ts` emits `sandbox:updated` with workspace + change type so mounted clients refresh.
7. `CodingRuntime` persists tool-result logs (`this.kernel.persistMessage`) and touches checkpoints (`runsGate.touchCheckpoint`), then on completion persists the final message, marks the agent idle, and returns `completed` (pre/mid-run abort returns `status: 'cancelled'` with accumulated `toolCalls`, `artifacts`, `runtimeEvents`, and `usage` without persisting a final response).

## Components involved
| Domain spec | Role |
| ---- | ---- |
| <../Domain Spec/Runtime.md> | Owns the coding flavor: session setup, provider-adapter bridge, status flips, final persist, and completed/failed/cancelled return |
| <../Domain Spec/Tools.md> | Owns `fs-write-tools.ts` (`writeFileHandler`/`editFileHandler`), `artifactsGate.create` calls, `sandbox:updated` emits, and `ToolExecutor` Guard/approval/L3/timeout enforcement |
| <../Domain Spec/Artifacts.md> | Owns `diff`/`file` artifact storage called by `Tools/fs-write-tools.ts` |
| <../Domain Spec/Runs.md> | Owns the compensation journal (`buildCompensationInverse`/`addCompensation`) the handler writes before each mutation |

Related: <./Runtime router and flavors.md> (how `coding|dev` tags route here), <./Provider adapters and streaming.md> (how the session's token stream is produced), <./Recovery and resume.md> (crash/resume interplay with an open session).

## Current state
Real: hardened `@crowdspace/pi-core` session over the live provider adapter, unified `Tools/fs-write-tools.ts` via `toolsGate.executeBatch` (no inline FS bypass), pre-write compensation journaling, `diff`/`file` artifact creates harvested into `producedArtifacts`, `sandbox:updated` emits, `resolveTools` lazy expansion, `transformContext` per-iteration budget, `formatToolOutput` 8 KB clamp, and `status: 'cancelled'` with preserved usage/artifacts/events on abort. Best-effort by design: compensation appends, artifact creates, and session events never fail the write itself — they warn and continue. No flag gates this loop beyond the provider keys it rides on.

## Alignment notes
`none found`

## User Decision:

## Target Contract
> Status: Target. Flow-scoped view. Authority stays in linked domain specs.
* Edit to artifact path stays with patch and diff plus sandbox emits.
* Run and test verification after edits has an explicit owner, tool path, and verified definition.
* Abort, lease, heartbeat, and orphan-sweep interplay has one documented contract.
* Resume semantics are explicit: replay, checkpoint-skip, or replan. Manual-only compensation without a contract is forbidden.
* Authority: Runtime, Tools, Artifacts, Runs standards.
## Open gaps
- Run/test verification after edits (whether the session executes tests, through which tool, and what counts as "verified") was not traced — the edit→artifact path is verified, the verify step is not.
- `AgentSession` abort/lease interplay (pi-core loop vs 15s heartbeat vs orphan sweep for long sessions) was not traced end to end.
- `sandbox:updated` ownership is resolved: `Tools/fs-write-tools.ts` is the sole emitter for `write_file`/`edit_file` (inline emits in `coding-runtime.ts` were removed).
- Resume semantics for an interrupted session (replay edits vs skip via checkpoint vs replan) are unverified; compensation undo is manual only.
