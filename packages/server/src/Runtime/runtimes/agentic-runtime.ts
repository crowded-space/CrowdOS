import { randomUUID } from 'node:crypto'
import type { ContextPacket, RuntimeResult, RuntimeEvent, ToolCallRecord, HistoryMessage, ResumeContext, TokenUsage, ModelModuleConfig } from '../types.js'
import type { EventBroker } from '../../EventBroker/event-broker-gate.js'
import { BaseRuntime } from './base-runtime.js'
import { enforcePerIterationBudget, resolvePacketContextCap } from '../kernel/context-budget.js'
import { compactContext, shouldProactivelyCompact } from '../kernel/context-compactor.js'
import { isContextLengthError } from '../providers/provider-errors.js'
import { formatToolOutputWithSpillover } from '../kernel/tool-output-formatter.js'
import { DoomLoopGuard } from '../kernel/doom-loop-guard.js'
import { toolsGate } from '../../Tools/tools-gate.js'
import { AGENT_COMPLETE, isLifecycleTool } from '../agent-control-tools.js'
import { clearToolExpansions, expandedToolSchemas } from '../../shared/core/tool-expansion-registry.js'
import type { AgentCompleteInput } from '../agent-control-tools.js'

type CacheableTokenUsage = TokenUsage & { cacheReadTokens?: number; cacheWriteTokens?: number }

function addUsage(target: CacheableTokenUsage, delta?: CacheableTokenUsage): void {
  if (!delta) return
  target.promptTokens += delta.promptTokens ?? 0
  target.completionTokens += delta.completionTokens ?? 0
  target.totalTokens += delta.totalTokens ?? 0
  if (typeof delta.cacheReadTokens === 'number' && delta.cacheReadTokens > 0) {
    target.cacheReadTokens = (target.cacheReadTokens ?? 0) + delta.cacheReadTokens
  }
  if (typeof delta.cacheWriteTokens === 'number' && delta.cacheWriteTokens > 0) {
    target.cacheWriteTokens = (target.cacheWriteTokens ?? 0) + delta.cacheWriteTokens
  }
}

export class AgenticRuntime extends BaseRuntime {
  readonly type = 'agentic' as const

  async execute(packet: ContextPacket, broker: EventBroker): Promise<RuntimeResult> {
    const resumeContext = (packet as unknown as { resumeContext?: ResumeContext | null }).resumeContext ?? null
    const completedIds = new Set(resumeContext?.completedCallIds ?? [])
    const runtimeEvents: RuntimeEvent[] = []
    const toolCallRecords: ToolCallRecord[] = []
    const totalUsage: CacheableTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    const doomLoopGuard = packet.policies.loopDetection !== false ? new DoomLoopGuard() : null

    try {
      // PERF-3 rollback switch: PER_ITERATION_BUDGET=false restores the legacy
      // behavior (assembly-time-only cap, memory preview on every iteration).
      const perIterationBudgetEnabled = process.env.PER_ITERATION_BUDGET !== 'false'

      await this.kernel.setAgentStatus(broker, packet.agentId, 'working')
      this.kernel.emitThinking(broker, packet.agentId, packet.channelId)

      let iteration = 0
      let finalResponse = ''
      let lastThoughts: string | undefined

      // Keep a local copy of message history to append tool execution outcomes
      const localHistory: HistoryMessage[] = [...packet.history]
      let pushedInitialUserTurn = false

      while (iteration < packet.policies.maxIterations) {
        iteration++

        // Cancellation checkpoint (HM2): stop before starting another paid model call
        if (packet.abortSignal?.aborted) {
          finalResponse = finalResponse || 'Run cancelled by user.'
          break
        }

        // Build a temporary request packet with a snapshot of the updated
        // history (the LLM request must not alias the live working array)
        let tempPacket: ContextPacket = {
          ...packet,
          history: [...localHistory],
        }

        // §21 lazy expansion: union in any capability schemas expanded during this run.
        tempPacket = this.withExpandedTools(tempPacket)

        const modelConfig = (packet as unknown as { _modelConfig?: ModelModuleConfig })._modelConfig
        const effectiveCap = resolvePacketContextCap(tempPacket)
        const activeUserInput = iteration > 1 && perIterationBudgetEnabled ? '' : tempPacket.userInput
        const activeMemoryPreview = iteration > 1 && perIterationBudgetEnabled ? undefined : tempPacket.memoryPreviewBlock

        if (
          perIterationBudgetEnabled &&
          effectiveCap &&
          shouldProactivelyCompact({
            systemPrompt: tempPacket.systemPrompt,
            history: localHistory,
            userInput: activeUserInput,
            memoryPreviewBlock: activeMemoryPreview,
            tools: tempPacket.tools,
            capTokens: effectiveCap,
          })
        ) {
          const compaction = await compactContext({
            history: localHistory,
            systemPrompt: tempPacket.systemPrompt,
            userInput: activeUserInput,
            memoryPreviewBlock: activeMemoryPreview,
            tools: tempPacket.tools,
            capTokens: effectiveCap,
            workspaceId: packet.workspaceId,
            channelId: packet.channelId,
            modelConfig,
            abortSignal: packet.abortSignal,
          })
          if (compaction.usage) {
            addUsage(totalUsage, compaction.usage as CacheableTokenUsage)
          }
          if (compaction.compacted) {
            localHistory.splice(0, localHistory.length, ...compaction.history)
            tempPacket = { ...tempPacket, history: [...localHistory] }
          }
        }

        // PERF-3: re-check the same char/token budget the assembler enforced,
        // now that monologue + tool-result turns have been appended. The memory
        // preview is injected on iteration 1 only — later calls rely on history.
        if (perIterationBudgetEnabled) {
          tempPacket = enforcePerIterationBudget(tempPacket, {
            dropMemoryPreview: iteration > 1,
            iterationIndex: iteration,
          })
        }

        let llmResponse
        try {
          llmResponse = await this.kernel.callLLM(
            tempPacket,
            broker,
            iteration > 1 && perIterationBudgetEnabled ? '' : undefined
          )
        } catch (llmErr) {
          if (!isContextLengthError(llmErr)) throw llmErr
          const compaction = await compactContext({
            history: localHistory,
            systemPrompt: tempPacket.systemPrompt,
            userInput: activeUserInput,
            memoryPreviewBlock: activeMemoryPreview,
            tools: tempPacket.tools,
            capTokens: effectiveCap,
            force: true,
            workspaceId: packet.workspaceId,
            channelId: packet.channelId,
            modelConfig,
            abortSignal: packet.abortSignal,
          })
          if (compaction.usage) {
            addUsage(totalUsage, compaction.usage as CacheableTokenUsage)
          }
          localHistory.splice(0, localHistory.length, ...compaction.history)
          tempPacket = { ...tempPacket, history: [...localHistory] }
          if (perIterationBudgetEnabled) {
            tempPacket = enforcePerIterationBudget(tempPacket, {
              dropMemoryPreview: iteration > 1,
              iterationIndex: iteration,
            })
          }
          llmResponse = await this.kernel.callLLM(
            tempPacket,
            broker,
            iteration > 1 && perIterationBudgetEnabled ? '' : undefined
          )
        }

        addUsage(totalUsage, llmResponse.usage as CacheableTokenUsage)

        if (llmResponse.thoughts) {
          lastThoughts = llmResponse.thoughts
          await this.kernel.persistMessage(
            broker, packet.channelId, packet.agentId,
            packet.agentName, packet.authorityLevel,
            llmResponse.thoughts, true,
            packet.runId ? { runId: packet.runId } : undefined,
            undefined,
            packet.workspaceId
          )

          if (!this.stateless && packet.authorityLevel !== 3) {
            const { hook, brief: cleanBrief } = this.summarizeThoughts(llmResponse.thoughts)
            this.writeReflectionNoteAsync({
              agentId: packet.agentId,
              channelId: packet.channelId,
              workspaceId: packet.workspaceId,
              authorityLevel: packet.authorityLevel,
              importanceScore: 0.6,
              hook,
              brief: cleanBrief,
              observed: `Reasoning cycle iteration ${iteration} for user input: "${packet.userInput.slice(0, 100)}"`,
              interpreted: llmResponse.thoughts.trim(),
              futureRelevance: "Retain task reasoning reflection for continuous contextual alignment.",
            })
          }
        }

        // Native tool calls from adapter (primary path)
        const nativeToolCalls = llmResponse.toolCalls || []

        // Check if model called agent_complete (native path)
        const completeCall = nativeToolCalls.find(tc => tc.name === AGENT_COMPLETE)
        if (completeCall) {
          finalResponse = (completeCall.input as unknown as AgentCompleteInput).response || llmResponse.content
          break
        }

        // Filter to executable tools (exclude lifecycle tools)
        const executableCalls = nativeToolCalls.filter(tc => !isLifecycleTool(tc.name))

        if (executableCalls.length === 0 || !packet.policies.allowToolCalls) {
          // No executable tools = implicit completion
          finalResponse = llmResponse.content
          break
        }

        // Ensure the triggering user turn sits once before the first assistant tool call
        if (!pushedInitialUserTurn) {
          const lastMsg = localHistory[localHistory.length - 1]
          if (!lastMsg || lastMsg.role !== 'user' || lastMsg.content !== packet.userInput) {
            localHistory.push({
              role: 'user',
              content: packet.userInput,
              timestamp: new Date(),
            })
          }
          pushedInitialUserTurn = true
        }

        // Push assistant turn with native tool calls attached.
        // isSelf marks this monologue for the budget trim policy: the newest
        // self turn is always preserved when trimming history (PERF-3).
        localHistory.push({
          role: 'assistant',
          content: llmResponse.content || '',
          authorName: packet.agentName,
          isSelf: true,
          timestamp: new Date(),
          toolCalls: llmResponse.toolCalls,
          ...(llmResponse.thinkingBlocks ? { thinkingBlocks: llmResponse.thinkingBlocks } : {}),
          ...(llmResponse.reasoningItems ? { reasoningItems: llmResponse.reasoningItems } : {}),
        })

        // Active doom-loop pre-dispatch check: halt before executing the 4th duplicate call.
        if (doomLoopGuard) {
          const planned = executableCalls
            .filter((tc) => !tc.parseError && !(tc.id && completedIds.has(tc.id)))
            .map((tc) => ({ toolName: tc.name, args: tc.input }))
          if (planned.length > 0) {
            const preCheck = doomLoopGuard.evaluateBeforeBatch(planned)
            if (preCheck.action === 'halt') {
              runtimeEvents.push(this.kernel.buildEvent('loop:detected', {
                agentId: packet.agentId,
                channelId: packet.channelId,
                toolName: preCheck.toolName,
                reason: preCheck.reason,
                repeatCount: preCheck.repeatCount,
              }))
              await this.kernel.setAgentStatus(broker, packet.agentId, 'idle')
              return {
                requestId: packet.requestId,
                agentId: packet.agentId,
                channelId: packet.channelId,
                finalResponse: preCheck.reason,
                runtimeEvents,
                toolCalls: toolCallRecords,
                usage: totalUsage,
                status: 'loop_detected',
              }
            }
          }
        }

        // Execute tool calls parsed from the response.
        // PERF-8: ToolExecutor.executeBatch classifies read vs write/side-effect
        // per tool; reads run concurrently (bounded), writes stay sequential in
        // call order. Results always return in request order.
        // Emit starts in call order before dispatch
        // ponytail: one id per call — two randomUUID()s broke start/complete correlation
        const callIds = executableCalls.map((tc) => tc.id || randomUUID());
        for (let ci = 0; ci < executableCalls.length; ci++) {
          const tc = executableCalls[ci];
          broker.emit('tool:start', {
            callId: callIds[ci],
            agentId: packet.agentId,
            channelId: packet.channelId,
            toolName: tc.name,
            runId: packet.runId ?? null,
            input: tc.input as Record<string, unknown>,
          })
          runtimeEvents.push(this.kernel.buildEvent('tool:start', { toolName: tc.name, agentId: packet.agentId }))
        }

        // Auto-thread agentId/channelId into memory tools before execution
        for (const tc of executableCalls) {
          const args = tc.input as Record<string, unknown>
          if (tc.name === 'open_memory' || tc.name === 'remember') {
            if (!args.agent_id) args.agent_id = packet.agentId
            if (!args.channel_id) args.channel_id = packet.channelId
          }
        }

        const toExecuteIndexes: number[] = []
        const skippedIndexes: Set<number> = new Set()
        const parseErrorIndexes: Set<number> = new Set()
        for (let idx = 0; idx < executableCalls.length; idx++) {
          const tc = executableCalls[idx]
          const cid = tc.id
          if (tc.parseError) {
            parseErrorIndexes.add(idx)
          } else if (cid && completedIds.has(cid)) {
            skippedIndexes.add(idx)
          } else {
            toExecuteIndexes.push(idx)
          }
        }
        const batchCalls = toExecuteIndexes.map((idx) => ({
          toolId: executableCalls[idx].name,
          args: executableCalls[idx].input as Record<string, unknown>,
          callId: callIds[idx],
        }))
        const batchResults = batchCalls.length > 0 ? await toolsGate.executeBatch(
          packet.agentId,
          batchCalls,
          {
            channelId: packet.channelId,
            workspaceId: packet.workspaceId,
            abortSignal: packet.abortSignal,
            runId: packet.runId,
            broker,
            // §31/§5.4: refuse memory-writing tools for stateless / L3 workers.
            stateless: this.stateless || packet.authorityLevel === 3,
          } as unknown as Record<string, unknown>
        ) : []
        const results: Array<{ success: boolean; output: string; error?: string; durationMs?: number }> = new Array(executableCalls.length)
        let batchCursor = 0
        for (let i = 0; i < executableCalls.length; i++) {
          if (parseErrorIndexes.has(i)) {
            const tc = executableCalls[i]
            results[i] = {
              success: false,
              output: '',
              error: `Malformed JSON arguments for tool "${tc.name}": ${tc.parseError}. Re-emit valid JSON matching the tool schema.`,
              durationMs: 0,
            }
          } else if (skippedIndexes.has(i)) {
            results[i] = { success: true, output: `[resumed] tool call ${executableCalls[i].id} previously completed — skipped re-execution`, durationMs: 0 }
          } else {
            results[i] = batchResults[batchCursor++]
          }
        }

        // Process results strictly in call order (event + persistence ordering preserved)
        for (let i = 0; i < executableCalls.length; i++) {
          const tc = executableCalls[i]
          const result = results[i]
          const callId = callIds[i]
          const durationMs = result.durationMs ?? 0

          broker.emit('tool:complete', {
            callId,
            agentId: packet.agentId,
            channelId: packet.channelId,
            toolName: tc.name,
            runId: packet.runId ?? null,
            output: result.success ? result.output : undefined,
            error: result.success ? undefined : result.error,
            success: result.success,
            durationMs
          })
          runtimeEvents.push(this.kernel.buildEvent('tool:complete', {
            toolName: tc.name,
            success: result.success,
            durationMs,
            agentId: packet.agentId
          }))

          toolCallRecords.push({
            toolName: tc.name,
            input: tc.input as Record<string, unknown>,
            output: result.success ? result.output : result.error || 'Unknown tool error',
            success: result.success,
            durationMs,
          })

          const rawOutcome = result.success ? result.output : `Error: ${result.error}`
          const formatted = await formatToolOutputWithSpillover({
            output: rawOutcome,
            workspaceId: packet.workspaceId,
            runId: packet.runId,
            callId,
          })
          let outcomeStr = formatted.content
          const truncated = formatted.truncated

          // Persist the tool result as an internal log message so it's audit-logged.
          // Human-readable content stays byte-identical; structured record rides alongside (DB-5).
          const seq = await this.kernel.persistMessage(
            broker, packet.channelId, packet.agentId,
            packet.agentName, packet.authorityLevel,
            `🛠️ [Tool Result: ${tc.name}]\n${outcomeStr}`,
            true,
            packet.runId ? { runId: packet.runId } : undefined,
            [{
              name: tc.name,
              args: tc.input,
              result: outcomeStr,
              truncated,
              durationMs: result.durationMs ?? null,
              callId: tc.id ?? null,
            }],
            packet.workspaceId
          )

          if (packet.runId && tc.id && seq > 0) {
            void (async () => {
              try {
                const { runsGate } = await import("../../Runs/runs-gate.js");
                await runsGate.touchCheckpoint(
                  packet.runId as string,
                  { watermarkSeq: seq, completedCallIds: [tc.id as string] },
                  packet.workspaceId
                );
              } catch (e) {
                console.warn(`[AgenticRuntime] checkpoint touch failed for ${tc.id}:`, (e as Error)?.message || e);
              }
            })()
          }

          if (doomLoopGuard && !parseErrorIndexes.has(i) && !skippedIndexes.has(i)) {
            const postCheck = doomLoopGuard.recordAfterCall(
              { toolName: tc.name, args: tc.input },
              { success: result.success, error: result.error, output: result.output },
            )
            if (postCheck.action === 'nudge') {
              outcomeStr += postCheck.nudgeText
            } else if (postCheck.action === 'halt') {
              runtimeEvents.push(this.kernel.buildEvent('loop:detected', {
                agentId: packet.agentId,
                channelId: packet.channelId,
                toolName: postCheck.toolName,
                reason: postCheck.reason,
                repeatCount: postCheck.repeatCount,
              }))
              await this.kernel.setAgentStatus(broker, packet.agentId, 'idle')
              return {
                requestId: packet.requestId,
                agentId: packet.agentId,
                channelId: packet.channelId,
                finalResponse: postCheck.reason,
                runtimeEvents,
                toolCalls: toolCallRecords,
                usage: totalUsage,
                status: 'loop_detected',
              }
            }
          }

          // Feed the clamped tool result back into the prompt history for the next iteration
          localHistory.push({
            role: 'tool',
            content: outcomeStr,
            toolCallId: tc.id,
            toolName: tc.name,
            timestamp: new Date(),
          })
        }

        // Set the latest content as fallback in case we max out iterations
        finalResponse = llmResponse.content
      }

      const wasCancelled = packet.abortSignal?.aborted === true
      if (wasCancelled) {
        try {
          await this.kernel.setAgentStatus(broker, packet.agentId, 'idle')
        } catch {}
        return {
          requestId: packet.requestId,
          agentId: packet.agentId,
          channelId: packet.channelId,
          finalResponse: '',
          runtimeEvents,
          toolCalls: toolCallRecords,
          usage: totalUsage,
          status: 'cancelled',
        }
      }

      // Guarantee non-empty final response
      const responseToPersist = finalResponse && finalResponse.trim().length > 0
        ? finalResponse
        : (lastThoughts ? `*Internal reasoning concluded without direct output:*\n\n${lastThoughts}` : "Task completed with no direct output.");

      await this.kernel.persistMessage(
        broker, packet.channelId, packet.agentId,
        packet.agentName, packet.authorityLevel,
        responseToPersist, false,
        this.buildFinalMessageMetadata(packet),
        undefined,
        packet.workspaceId
      )

      await this.kernel.setAgentStatus(broker, packet.agentId, 'idle')

      return {
        requestId: packet.requestId,
        agentId: packet.agentId,
        channelId: packet.channelId,
        finalResponse: responseToPersist,
        runtimeEvents,
        toolCalls: toolCallRecords,
        usage: totalUsage,
        status: 'completed',
      }
    } catch (err) {
      console.error(`[AgenticRuntime] Error:`, err)
      try {
        await this.kernel.setAgentStatus(broker, packet.agentId, 'idle')
      } catch {}
      return await this.buildFailedResult(packet, err, broker, totalUsage)
    } finally {
      // §21: a finished run’s expansions are no longer reachable, so drop them
      // rather than letting the registry grow one entry per run forever.
      clearToolExpansions(packet.runId ?? null)
    }
  }

  /** Union lazily-expanded capability schemas into the packet's tool list. */
  private withExpandedTools(packet: ContextPacket): ContextPacket {
    let expanded: ReturnType<typeof expandedToolSchemas>
    try {
      expanded = expandedToolSchemas(packet.runId ?? null)
    } catch {
      return packet
    }
    if (expanded.length === 0) return packet

    const existing = packet.tools ?? []
    const known = new Set(existing.map((t) => t.name))
    const additions = expanded.filter((t) => !known.has(t.name))
    if (additions.length === 0) return packet
    return { ...packet, tools: [...existing, ...additions] }
  }
}
