import { performance } from 'node:perf_hooks'
import { messageGate } from '../../Messages/message-gate.js'
import { agentGate } from '../../Agents/agent-gate.js'
import type { EventBroker } from '../../EventBroker/event-broker-gate.js'
import type { StructuredToolCall } from '../../Messages/message-gate.js'
import type { RuntimeStatus } from '../../types/runtime.types.js'
import type {
  ContextPacket,
  RuntimeResult,
  RuntimeEvent,
  LLMResponse,
} from '../types.js'
import { ProviderRegistry } from '../providers/provider-registry.js'
import { callWithProviderRetry } from '../providers/provider-retry.js'
import { ReActStreamParser } from './re-act-stream-parser.js'
import { logMetric } from '../../shared/core/structured-log.js'
import { recordTiming } from '../../shared/core/perf-metrics.js'
import { createChunkCoalescer, resolveStreamBatchMs, type ChunkCoalescer } from '../../shared/core/stream-coalescer.js'

/** Coalesce per-token stream emissions (STREAM_BATCH_MS=0 disables). */
const STREAM_BATCH_MS = resolveStreamBatchMs(process.env.STREAM_BATCH_MS)

interface StreamBufferEntry {
  broker: EventBroker
  channelId: string
  agentId: string
  isThoughts: boolean
  coalescer: ChunkCoalescer
}

export interface RuntimeKernelOptions {
  /** When false, `persistMessage` becomes a no-op (quiet mode for swarm workers). Defaults to true. */
  persistMessages?: boolean
}

export class RuntimeKernel {
  private readonly streamBuffers = new Map<string, StreamBufferEntry>()
  private readonly persistMessages: boolean

  constructor(options: RuntimeKernelOptions = {}) {
    this.persistMessages = options.persistMessages ?? true
  }

  private static streamKey(channelId: string, agentId: string, isThoughts?: boolean): string {
    return `${channelId}:${agentId}:${isThoughts ? 't' : 'c'}`
  }

  async callLLM(
    packet: ContextPacket,
    broker?: EventBroker,
    userPromptOverride?: string
  ): Promise<LLMResponse> {
    const start = performance.now()
    // SCL-3: OTel span for llm stage keyed by runId (via observabilityGate)
    const obsMod: typeof import("../../Observability/observability-gate.js") | null = await import("../../Observability/observability-gate.js").catch(() => null);
    const tracing = obsMod?.observabilityGate ?? null;
    const runId = (packet as unknown as { runId?: string | null }).runId ?? null;
    const span = tracing ? tracing.startSpan("llm", { runId, channelId: packet.channelId, agentId: packet.agentId, attributes: { provider: packet.metadata.provider, model: packet.metadata.modelName } }) : null;
    try {
      const res = await this._callLLM(packet, broker, userPromptOverride)
      if (span && tracing) tracing.endSpan(span, { attributes: { promptTokens: res.usage?.promptTokens ?? 0, completionTokens: res.usage?.completionTokens ?? 0 } });
      return res;
    } catch (err) {
      if (span && tracing) tracing.endSpan(span, { error: err });
      throw err;
    } finally {
      const durationMs = Math.round(performance.now() - start)
      recordTiming('llm.call', durationMs)
      logMetric({ stage: 'llm.call', durationMs, provider: packet.metadata.provider, model: packet.metadata.modelName, agent: packet.agentName, runId: runId ?? undefined })
      this.flushStreams(packet.channelId, packet.agentId)
    }
  }

  private async _callLLM(
    packet: ContextPacket,
    broker?: EventBroker,
    userPromptOverride?: string
  ): Promise<LLMResponse> {
    const adapter = ProviderRegistry.get(packet.metadata.provider)
    const modelConfig = (packet as any)._modelConfig

    const shouldStream = broker && packet.policies.streamOutput && adapter.supportsStreaming
    const streamTurnId = packet.streamTurnId ?? packet.requestId

    if (shouldStream && broker) {
      let thoughtsBuffer = ''
      let contentBuffer = ''

      const onChunk = (chunk: { content: string; thoughts?: string; isThoughts?: boolean }) => {
        if (!chunk.content) return

        if (chunk.isThoughts) {
          thoughtsBuffer += chunk.content
          this.streamChunk(broker, packet.channelId, packet.agentId, chunk.content, true, true, streamTurnId)
        } else {
          contentBuffer += chunk.content
          this.streamChunk(broker, packet.channelId, packet.agentId, chunk.content, false, true, streamTurnId)
        }
      }

      const rawResponse = await callWithProviderRetry(
        (markStreamStarted) =>
          adapter.call(
            modelConfig,
            {
              systemPrompt: packet.systemPrompt,
              systemPromptStaticLength: packet.systemPromptStaticLength,
              promptCacheKey: `${packet.workspaceId}:${packet.agentId}:${packet.channelId}`,
              userPrompt: buildUserPrompt(packet, userPromptOverride),
              history: packet.history,
              tools: packet.tools,
            },
            (chunk) => {
              markStreamStarted()
              onChunk(chunk)
            },
            { signal: packet.abortSignal }
          ),
        { signal: packet.abortSignal, label: 'RuntimeKernel' }
      )

      let resolvedContent = rawResponse.content || contentBuffer
      let resolvedThoughts = rawResponse.thoughts || (thoughtsBuffer.trim() || undefined)

      const hasNativeToolCalls = rawResponse.toolCalls && rawResponse.toolCalls.length > 0
      if (!resolvedThoughts && resolvedContent && !hasNativeToolCalls) {
        const parsed = ReActStreamParser.parse(resolvedContent)
        if (parsed.thoughts) {
          resolvedThoughts = parsed.thoughts
          resolvedContent = parsed.content
        }
      }

      return {
        ...rawResponse,
        content: resolvedContent,
        thoughts: resolvedThoughts,
      }
    }

    const rawResponse = await callWithProviderRetry(
      () =>
        adapter.call(
          modelConfig,
          {
            systemPrompt: packet.systemPrompt,
            systemPromptStaticLength: packet.systemPromptStaticLength,
            promptCacheKey: `${packet.workspaceId}:${packet.agentId}:${packet.channelId}`,
            userPrompt: buildUserPrompt(packet, userPromptOverride),
            history: packet.history,
            tools: packet.tools,
          },
          undefined,
          { signal: packet.abortSignal }
        ),
      { signal: packet.abortSignal, label: 'RuntimeKernel' }
    )

    const hasNativeToolCalls = rawResponse.toolCalls && rawResponse.toolCalls.length > 0
    const parsed = hasNativeToolCalls
      ? { thoughts: '', content: rawResponse.content }
      : ReActStreamParser.parse(rawResponse.content)

    // For synchronous calls, if streaming is requested, we emit the completed block as a single chunk instantly (no delay)
    if (broker && packet.policies.streamOutput) {
      if (parsed.thoughts || rawResponse.thoughts) {
        this.streamChunk(broker, packet.channelId, packet.agentId, parsed.thoughts || rawResponse.thoughts || '', true, false, streamTurnId)
      }
      this.streamChunk(broker, packet.channelId, packet.agentId, parsed.content, false, false, streamTurnId)
    }

    return {
      ...rawResponse,
      content: parsed.content,
      thoughts: parsed.thoughts || rawResponse.thoughts,
    }
  }

  async persistMessage(
    broker: EventBroker,
    channelId: string,
    agentId: string,
    agentName: string,
    authorityLevel: number,
    content: string,
    isInternalMonologue: boolean,
    metadata?: Record<string, unknown> | undefined,
    toolCalls?: StructuredToolCall[] | undefined,
    workspaceId?: string | null | undefined
  ): Promise<number> {
    // Quiet mode (swarm workers): skip DB persistence and return 0 so callers skip checkpointing.
    if (!this.persistMessages) return 0

    const start = performance.now()
    const runId = (metadata as Record<string, unknown> | undefined)?.runId as string | undefined ?? null
    const obsMod: typeof import("../../Observability/observability-gate.js") | null = await import("../../Observability/observability-gate.js").catch(() => null);
    const tracing = obsMod?.observabilityGate ?? null;
    const span = tracing ? tracing.startSpan("persist", { runId, channelId, agentId, attributes: { op: "persist.message" } }) : null;

    // Messages owns the table: sequence + insert + emit live in messageGate.append.
    let sequenceNumber: number
    try {
      const row = await messageGate.append(
        {
          channelId,
          authorId: agentId,
          authorName: agentName,
          authorLevel: authorityLevel,
          authorType: "agent",
          content,
          mentions: [],
          metadata,
          toolCalls,
          isInternalMonologue,
          workspaceId: workspaceId ?? null,
        },
        { broker }
      );
      sequenceNumber = row.sequenceNumber;
    } catch (err) {
      if (span && tracing) tracing.endSpan(span, { error: err })
      throw err
    }

    const persistDurationMs = Math.round(performance.now() - start)
    recordTiming('persist.message', persistDurationMs)
    logMetric({ stage: 'persist.message', durationMs: persistDurationMs, channelId, runId: runId ?? undefined })
    if (span && tracing) tracing.endSpan(span, { attributes: { durationMs: persistDurationMs } })

    return sequenceNumber
  }

  async setAgentStatus(
    broker: EventBroker,
    agentId: string,
    status: RuntimeStatus
  ): Promise<void> {
    // Agents owns agents.status + runtime_states: flip + heartbeat + emit live in agentGate.
    await agentGate.setStatus(agentId, status, { broker });
  }

  streamChunk(
    broker: EventBroker,
    channelId: string,
    agentId: string,
    chunk: string,
    isThoughts?: boolean,
    streamed?: boolean,
    streamTurnId?: string
  ): void {
    // Non-streamed single-block emissions go out immediately — batching only
    // applies to live token streams where per-token events dominate.
    if (!streamed || STREAM_BATCH_MS <= 0) {
      broker.emit(
        'message:stream',
        { channelId, agentId, chunk, isThoughts, streamed, ...(streamTurnId ? { streamTurnId } : {}) },
        { channelId }
      )
      return
    }

    const key = RuntimeKernel.streamKey(channelId, agentId, isThoughts)
    let entry = this.streamBuffers.get(key)
    if (!entry) {
      const thoughtFlag = !!isThoughts
      const created: StreamBufferEntry = {
        broker,
        channelId,
        agentId,
        isThoughts: thoughtFlag,
        coalescer: createChunkCoalescer(
          (content) => {
            broker.emit(
              'message:stream',
              { channelId, agentId, chunk: content, isThoughts: thoughtFlag, streamed: true, ...(streamTurnId ? { streamTurnId } : {}) },
              { channelId }
            )
          },
          STREAM_BATCH_MS,
          () => this.streamBuffers.delete(key)
        ),
      }
      this.streamBuffers.set(key, created)
      entry = created
    }
    entry.coalescer.push(chunk)
  }

  private flushStreamEntry(key: string, entry: StreamBufferEntry): void {
    entry.coalescer.flush()
    if (!entry.coalescer.pending && this.streamBuffers.get(key) === entry) {
      this.streamBuffers.delete(key)
    }
  }

  /**
   * Force-flush any pending buffered stream chunks for a channel/agent.
   * Called when the model stream completes so trailing tokens are not delayed
   * by up to one batch window.
   */
  flushStreams(channelId?: string, agentId?: string): void {
    for (const [key, entry] of [...this.streamBuffers]) {
      if (channelId !== undefined && entry.channelId !== channelId) continue
      if (agentId !== undefined && entry.agentId !== agentId) continue
      this.flushStreamEntry(key, entry)
    }
  }

  emitThinking(
    broker: EventBroker,
    agentId: string,
    channelId: string
  ): void {
    broker.emit('agent:thinking', { agentId, channelId }, { channelId })
  }

  buildEvent(
    type: RuntimeEvent['type'],
    payload: Record<string, unknown>
  ): RuntimeEvent {
    return { type, payload, timestamp: new Date() }
  }

  buildFailedResult(
    packet: ContextPacket,
    error: unknown
  ): RuntimeResult {
    const errorMessage = error instanceof Error ? error.message : String(error)
    return {
      requestId: packet.requestId,
      agentId: packet.agentId,
      channelId: packet.channelId,
      finalResponse: `Runtime execution failed: ${errorMessage}`,
      runtimeEvents: [
        this.buildEvent('agent:status', { agentId: packet.agentId, status: 'idle' }),
      ],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      status: 'failed',
    }
  }
}

/**
 * Build the effective userPrompt for an LLM call.
 * If the ContextPacket has a memoryPreviewBlock, it is prepended so the agent
 * sees its memory hooks before the current message.
 */
function buildUserPrompt(packet: ContextPacket, override?: string): string {
  const base = override ?? packet.userInput
  if (!packet.memoryPreviewBlock) return base
  return `${packet.memoryPreviewBlock}\n\n${base}`
}
