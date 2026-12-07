import type { ContextPacket, RuntimeResult, IRuntime, LLMResponse, RuntimeType } from '../types.js'
import type { EventBroker } from '../../EventBroker/event-broker-gate.js'
import { RuntimeKernel } from '../kernel/runtime-kernel.js'
import { ProviderAbortError } from '../providers/provider-errors.js'
import { callWithProviderRetry } from '../providers/provider-retry.js'
import type { AgentAbortError } from '@crowdspace/pi-core'

export interface BaseRuntimeOptions {
  /** Kernel used for this runtime (quiet mode disables channel message persistence). */
  kernel?: RuntimeKernel
  /** §31: L3 workers are stateless and must not write reflection notes. Defaults to true. */
  persistMemories?: boolean
  /** §31: Propagated onto tool calls so memory-writing tools are refused. Defaults to false. */
  stateless?: boolean
}

export abstract class BaseRuntime implements IRuntime {
  abstract readonly type: RuntimeType
  protected readonly kernel: RuntimeKernel
  protected readonly persistMemories: boolean
  protected readonly stateless: boolean

  constructor(options: BaseRuntimeOptions = {}) {
    this.kernel = options.kernel ?? new RuntimeKernel()
    this.persistMemories = options.persistMemories ?? true
    this.stateless = options.stateless ?? false
  }

  abstract execute(packet: ContextPacket, broker: EventBroker): Promise<RuntimeResult>

  /** Fire-and-forget reflection memory note; failures are logged only. */
  protected writeReflectionNoteAsync(note: {
    agentId: string
    channelId: string
    workspaceId?: string | null
    authorityLevel?: number
    importanceScore?: number
    hook: string
    brief: string
    observed: string
    interpreted: string
    futureRelevance: string
  }): void {
    // §31/§5.4: stateless / L3 workers must not accumulate private memory.
    if (!this.persistMemories || this.stateless || note.authorityLevel === 3) return
    void (async () => {
      try {
        const { createMemoryNote } = await import("../../Memories/memories-gate.js")
        await createMemoryNote({
          agentId: note.agentId,
          channelId: note.channelId,
          noteType: "reflection",
          importanceScore: note.importanceScore ?? 0.6,
          sourceType: "self_reflection",
          hook: note.hook,
          brief: note.brief,
          observed: note.observed,
          interpreted: note.interpreted,
          futureRelevance: note.futureRelevance,
        }, { workspaceId: note.workspaceId })
      } catch (err) {
        console.error(`[${this.constructor.name}] Failed to auto-write monologue reflection note:`, err)
      }
    })()
  }

  /** Build final persisted message metadata carrying runId, runtimeType, streamTurnId, and any rollback report. */
  protected buildFinalMessageMetadata(packet: ContextPacket): Record<string, unknown> | undefined {
    const meta: Record<string, unknown> = {}
    if (packet.runId) meta.runId = packet.runId
    const runtimeType = packet.metadata?.runtimeType ?? this.type
    if (runtimeType) meta.runtimeType = runtimeType
    const streamTurnId = packet.streamTurnId ?? packet.requestId
    if (streamTurnId) meta.streamTurnId = streamTurnId
    const rolledBackFrom = packet.metadata?.routeDecision?.rolledBackFrom
    if (rolledBackFrom) meta.rolledBackFrom = rolledBackFrom
    return Object.keys(meta).length > 0 ? meta : undefined
  }

  /** Extract hook/brief summary fields from a monologue for the reflection note. */
  protected summarizeThoughts(thoughts: string): { hook: string; brief: string; cleanBrief: string } {
    const cleanThoughts = thoughts.trim()
    const sentences = cleanThoughts.split(/[.!?]\s+/)
    const firstSentence = sentences[0] || ""
    const hook = firstSentence.length > 80 ? firstSentence.slice(0, 77) + "..." : firstSentence || "Reflected on task execution."
    const brief = sentences.slice(0, 3).join(". ")
    const cleanBrief = brief.length > 150 ? brief.slice(0, 147) + "..." : brief || "Analyzed task details and formulated execution path."
    return { hook, brief: cleanBrief, cleanBrief }
  }

  protected async buildFailedResult(
    packet: ContextPacket,
    error: unknown,
    broker?: EventBroker,
    totalUsage?: { promptTokens: number; completionTokens: number; totalTokens: number }
  ): Promise<RuntimeResult> {
    const usage = {
      promptTokens: totalUsage?.promptTokens ?? 0,
      completionTokens: totalUsage?.completionTokens ?? 0,
      totalTokens: totalUsage?.totalTokens ?? 0,
    }
    // User-initiated cancellation is not a failure — report cleanly, persist nothing.
    const isAbort =
      packet.abortSignal?.aborted === true ||
      error instanceof ProviderAbortError ||
      (error as Partial<AgentAbortError>)?.name === 'AgentAbortError' ||
      (error instanceof Error && (error.name === 'AbortError' || /abort/i.test(error.message)))
    if (isAbort) {
      return {
        requestId: packet.requestId,
        agentId: packet.agentId,
        channelId: packet.channelId,
        finalResponse: 'Run cancelled by user.',
        runtimeEvents: [
          this.kernel.buildEvent('agent:status', { agentId: packet.agentId, status: 'idle' }),
        ],
        usage,
        status: 'cancelled',
      }
    }

    const errorMessage = error instanceof Error ? error.message : String(error)
    const failureMsg = `⚠️ [Agent Runtime Warning] Request could not be completed: ${errorMessage}`
    if (broker) {
      try {
        await this.kernel.persistMessage(
          broker, packet.channelId, packet.agentId,
          packet.agentName, packet.authorityLevel,
          failureMsg, false,
          this.buildFinalMessageMetadata(packet),
          undefined,
          packet.workspaceId
        )
      } catch (persistErr) {
        console.error('[BaseRuntime] Failed to persist runtime error message:', persistErr)
      }
    }
    return {
      requestId: packet.requestId,
      agentId: packet.agentId,
      channelId: packet.channelId,
      finalResponse: `[${this.type}Runtime] Execution failed: ${errorMessage}`,
      runtimeEvents: [
        this.kernel.buildEvent('agent:status', { agentId: packet.agentId, status: 'idle' }),
      ],
      usage,
      status: 'failed',
    }
  }

  /** Pre-stream failure retry: up to 2 retries (1s, 2s) before first stream chunk. */
  protected async invokeProviderWithPreStreamRetry(
    attempt: (markStreamStarted: () => void) => Promise<LLMResponse>,
    signal?: AbortSignal
  ): Promise<LLMResponse> {
    return callWithProviderRetry(attempt, {
      maxRetries: 2,
      baseDelayMs: 1000,
      jitter: false,
      signal,
      label: this.constructor.name,
    })
  }
}
