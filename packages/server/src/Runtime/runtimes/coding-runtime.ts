import type {
  ContextPacket,
  RuntimeResult,
  LLMRequest,
  LLMResponse,
  ModelModuleConfig,
  HistoryMessage,
  RawToolCall,
  ResumeContext,
  TokenUsage,
} from '../types.js';
import type { EventBroker } from '../../EventBroker/event-broker-gate.js';
import { BaseRuntime } from './base-runtime.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import {
  AgentSession,
  type PiModelAdapter,
  type PiMessage,
  type PiToolSchema,
  type PiToolCall,
  type AgentTool,
  type AgentToolExecResult,
} from '@crowdspace/pi-core';
import { PiToolBridge, type PiToolBridgeContext } from '../bridges/pi-tool-bridge.js';
import { PiEventBridge } from '../bridges/pi-event-bridge.js';
import { enforcePerIterationBudget, resolvePacketContextCap } from '../kernel/context-budget.js';
import { compactContext, shouldProactivelyCompact } from '../kernel/context-compactor.js';
import { isContextLengthError } from '../providers/provider-errors.js';
import { formatToolOutputWithSpillover, clampToolOutputSync } from '../kernel/tool-output-formatter.js';
import { DoomLoopGuard } from '../kernel/doom-loop-guard.js';
import { toolsGate } from '../../Tools/tools-gate.js';
import { clearToolExpansions, expandedToolSchemas } from '../../shared/core/tool-expansion-registry.js';

type CacheableTokenUsage = TokenUsage & { cacheReadTokens?: number; cacheWriteTokens?: number };

function addUsage(target: CacheableTokenUsage, delta?: CacheableTokenUsage): void {
  if (!delta) return;
  target.promptTokens += delta.promptTokens ?? 0;
  target.completionTokens += delta.completionTokens ?? 0;
  target.totalTokens += delta.totalTokens ?? 0;
  if (typeof delta.cacheReadTokens === 'number' && delta.cacheReadTokens > 0) {
    target.cacheReadTokens = (target.cacheReadTokens ?? 0) + delta.cacheReadTokens;
  }
  if (typeof delta.cacheWriteTokens === 'number' && delta.cacheWriteTokens > 0) {
    target.cacheWriteTokens = (target.cacheWriteTokens ?? 0) + delta.cacheWriteTokens;
  }
}

function mergeCacheUsage(base: CacheableTokenUsage, source: CacheableTokenUsage): CacheableTokenUsage {
  const merged: CacheableTokenUsage = {
    promptTokens: base.promptTokens,
    completionTokens: base.completionTokens,
    totalTokens: base.totalTokens,
  };
  if (typeof source.cacheReadTokens === 'number' && source.cacheReadTokens > 0) {
    merged.cacheReadTokens = source.cacheReadTokens;
  }
  if (typeof source.cacheWriteTokens === 'number' && source.cacheWriteTokens > 0) {
    merged.cacheWriteTokens = source.cacheWriteTokens;
  }
  return merged;
}

function toPiToolCall(tc: RawToolCall): PiToolCall {
  return {
    id: tc.id,
    name: tc.name,
    arguments: tc.input ?? {},
    ...(tc.thoughtSignature !== undefined ? { thoughtSignature: tc.thoughtSignature } : {}),
    ...(tc.parseError !== undefined ? { parseError: tc.parseError } : {}),
    ...(tc.rawArguments !== undefined ? { rawArguments: tc.rawArguments } : {}),
  };
}

function toRawToolCall(tc: PiToolCall): RawToolCall {
  return {
    id: tc.id,
    name: tc.name,
    input: tc.arguments ?? {},
    ...(tc.thoughtSignature !== undefined ? { thoughtSignature: tc.thoughtSignature } : {}),
    ...(tc.parseError !== undefined ? { parseError: tc.parseError } : {}),
    ...(tc.rawArguments !== undefined ? { rawArguments: tc.rawArguments } : {}),
  };
}

function historyToPiMessage(h: HistoryMessage): PiMessage {
  return {
    role: h.role,
    content: h.content,
    ...(h.toolName || h.authorName ? { name: h.toolName ?? h.authorName } : {}),
    ...(h.toolCallId !== undefined ? { toolCallId: h.toolCallId } : {}),
    ...(h.toolCalls && h.toolCalls.length > 0 ? { toolCalls: h.toolCalls.map(toPiToolCall) } : {}),
    ...(h.thinkingBlocks !== undefined ? { thinkingBlocks: h.thinkingBlocks } : {}),
    ...(h.reasoningItems !== undefined ? { reasoningItems: h.reasoningItems } : {}),
  };
}

function piToHistoryMessage(m: PiMessage): HistoryMessage {
  return {
    role: m.role,
    content: m.content || '',
    timestamp: new Date(),
    ...(m.role === 'assistant' ? { isSelf: true } : {}),
    ...(m.role === 'tool' ? { toolName: m.name || 'tool' } : m.name ? { authorName: m.name } : {}),
    ...(m.toolCallId !== undefined ? { toolCallId: m.toolCallId } : {}),
    ...(m.toolCalls && m.toolCalls.length > 0 ? { toolCalls: m.toolCalls.map(toRawToolCall) } : {}),
    ...(m.thinkingBlocks !== undefined ? { thinkingBlocks: m.thinkingBlocks as HistoryMessage['thinkingBlocks'] } : {}),
    ...(m.reasoningItems !== undefined ? { reasoningItems: m.reasoningItems } : {}),
  };
}

export class CodingRuntime extends BaseRuntime {
  readonly type = 'coding' as const;

  async execute(packet: ContextPacket, broker: EventBroker): Promise<RuntimeResult> {
    const totalUsage: CacheableTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const producedArtifacts: Array<{ id: string; type: string; persisted: boolean }> = [];
    let activeBridge: ReturnType<typeof PiEventBridge.pipeToBroker> | null = null;
    const doomLoopGuard = packet.policies.loopDetection !== false ? new DoomLoopGuard() : null;
    let detectedLoop: { toolName: string; reason: string; repeatCount: number } | null = null;
    const preformattedOutputs = new Map<string, { content: string; truncated: boolean }>();
    try {
      // Cancellation checkpoint (HM2)
      if (packet.abortSignal?.aborted) {
        return {
          requestId: packet.requestId,
          agentId: packet.agentId,
          channelId: packet.channelId,
          finalResponse: 'Run cancelled by user.',
          runtimeEvents: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          status: 'cancelled',
        };
      }

      await this.kernel.setAgentStatus(broker, packet.agentId, 'working');
      this.kernel.emitThinking(broker, packet.agentId, packet.channelId);

      const modelConfig = (packet as any)._modelConfig as ModelModuleConfig | undefined;
      if (!modelConfig) {
        throw Object.assign(
          new Error(`Coding run for agent ${packet.agentName} has no resolved model config. Bind the agent to a model module first.`),
          { code: "MODEL_MODULE_NOT_CONFIGURED", statusCode: 400 },
        );
      }

      const adapter = ProviderRegistry.get(modelConfig.provider);
      const isStateless = this.stateless || packet.authorityLevel === 3;
      const resumeContext = (packet as unknown as { resumeContext?: ResumeContext | null }).resumeContext ?? null;
      const completedIds = new Set(resumeContext?.completedCallIds ?? []);
      const perIterationBudgetEnabled = process.env.PER_ITERATION_BUDGET !== 'false';
      let reactiveCompactionState: { baseRawCount: number; compactedHistory: HistoryMessage[] } | null = null;
      let lastRawNonSystemCount = 0;

      // Construct dynamic PiModelAdapter that invokes the registered ProviderAdapter.
      // The run's abortSignal rides through pi-core (CAN-1): loop boundaries,
      // tool dispatch, and provider fetches all observe it.
      const piAdapter: PiModelAdapter = async (config, messages, tools, onChunk, signal) => {
        const history: HistoryMessage[] = [];
        let systemPrompt = '';

        for (const msg of messages) {
          if (msg.role === 'system') {
            systemPrompt += (systemPrompt ? '\n\n' : '') + msg.content;
          } else {
            history.push(piToHistoryMessage(msg));
          }
        }

        const systemPromptStaticLength = (packet as ContextPacket & { systemPromptStaticLength?: number }).systemPromptStaticLength;
        const llmRequest: LLMRequest & { systemPromptStaticLength?: number; promptCacheKey?: string } = {
          systemPrompt: systemPrompt || packet.systemPrompt,
          userPrompt: history.length === 0 ? packet.userInput : '',
          history,
          temperature: config.temperature ?? modelConfig.temperature ?? 0.2,
          maxTokens: config.maxOutputTokens ?? modelConfig.maxOutputTokens ?? 4096,
          ...(systemPromptStaticLength !== undefined ? { systemPromptStaticLength } : {}),
          promptCacheKey: `${packet.workspaceId}:${packet.agentId}:${packet.channelId}`,
          tools: tools.map((t: PiToolSchema) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters as any,
          })),
        };

        // CAN-1: pre-stream retry policy + caller signal into the provider fetch
        const invokeAdapterOnce = () =>
          this.invokeProviderWithPreStreamRetry(async (markStreamStarted) =>
            adapter.call(
              {
                ...modelConfig,
                ...config,
              },
              llmRequest,
              (chunk) => {
                markStreamStarted();
                if (onChunk) {
                  onChunk({
                    content: chunk.content,
                    thoughts: chunk.thoughts,
                    isThoughts: chunk.isThoughts,
                  });
                }
              },
              { signal: signal ?? packet.abortSignal }
            ),
            signal ?? packet.abortSignal
          );

        let response: LLMResponse;
        try {
          response = await invokeAdapterOnce();
        } catch (err) {
          if (!isContextLengthError(err)) throw err;
          const compaction = await compactContext({
            history,
            systemPrompt: llmRequest.systemPrompt,
            userInput: llmRequest.userPrompt,
            tools: llmRequest.tools,
            capTokens: resolvePacketContextCap(packet),
            force: true,
            workspaceId: packet.workspaceId,
            channelId: packet.channelId,
            modelConfig,
            abortSignal: signal ?? packet.abortSignal,
          });
          if (compaction.usage) {
            addUsage(totalUsage, compaction.usage as CacheableTokenUsage);
          }
          reactiveCompactionState = {
            baseRawCount: lastRawNonSystemCount || history.length,
            compactedHistory: compaction.history,
          };
          llmRequest.history = compaction.history;
          response = await invokeAdapterOnce();
        }
        if (response.usage) {
          addUsage(totalUsage, response.usage as CacheableTokenUsage);
        }

        const toolCalls: PiToolCall[] = (response.toolCalls || []).map(toPiToolCall);

        return {
          content: response.content,
          thoughts: response.thoughts,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          ...(response.thinkingBlocks !== undefined ? { thinkingBlocks: response.thinkingBlocks } : {}),
          ...(response.reasoningItems !== undefined ? { reasoningItems: response.reasoningItems } : {}),
          usage: response.usage,
          finishReason: response.finishReason,
        };
      };

      const bridgeCtx: PiToolBridgeContext = {
        agentId: packet.agentId,
        channelId: packet.channelId,
        workspaceId: packet.workspaceId,
        authorityLevel: packet.authorityLevel,
        broker,
        runId: packet.runId ?? null,
        abortSignal: packet.abortSignal,
        stateless: isStateless,
      };

      const allowToolCalls = packet.policies.allowToolCalls !== false;
      const baseTools: AgentTool[] = allowToolCalls
        ? [
            ...PiToolBridge.createCodingTools(bridgeCtx),
            ...(await PiToolBridge.createAgentCustomTools(bridgeCtx)),
          ]
        : [];

      const initialHistory: PiMessage[] = (packet.history || []).map(historyToPiMessage);

      // Initialize Pi AgentSession
      const session = new AgentSession({
        sessionId: `session_${packet.agentId}_${packet.channelId}`,
        modelConfig: {
          provider: modelConfig.provider as any,
          modelName: modelConfig.modelName,
          temperature: modelConfig.temperature ?? 0.2,
          maxOutputTokens: modelConfig.maxOutputTokens ?? 4096,
        },
        modelAdapter: piAdapter,
        systemPrompt: packet.systemPrompt,
        tools: baseTools,
        initialHistory,
        maxSteps: packet.policies.maxIterations,
        resolveTools: ({ currentTools }) => {
          if (!allowToolCalls) return [];
          const expanded = expandedToolSchemas(packet.runId ?? null);
          if (expanded.length === 0) return currentTools;
          const known = new Set(currentTools.map((t) => t.name));
          const additions = PiToolBridge.createExpandedTools(
            bridgeCtx,
            expanded.filter((s) => !known.has(s.name))
          );
          return additions.length > 0 ? [...currentTools, ...additions] : currentTools;
        },
        transformContext: async (messages, ctx) => {
          const systemMsgs: PiMessage[] = [];
          const rawNonSystem: HistoryMessage[] = [];
          for (const m of messages) {
            if (m.role === 'system') {
              systemMsgs.push(m);
            } else {
              rawNonSystem.push(piToHistoryMessage(m));
            }
          }
          lastRawNonSystemCount = rawNonSystem.length;

          let workingHistory: HistoryMessage[] = reactiveCompactionState
            ? [
                ...reactiveCompactionState.compactedHistory,
                ...rawNonSystem.slice(reactiveCompactionState.baseRawCount),
              ]
            : rawNonSystem;

          if (!perIterationBudgetEnabled) {
            return [...systemMsgs, ...workingHistory.map(historyToPiMessage)];
          }

          const tempPacket: ContextPacket = {
            ...packet,
            history: workingHistory,
            memoryPreviewBlock: ctx.step > 1 ? undefined : packet.memoryPreviewBlock,
            tools: ctx.tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.parameters as Record<string, unknown>,
            })),
          };
          const effectiveCap = resolvePacketContextCap(tempPacket);
          const activeUserInput = ctx.step > 1 ? '' : packet.userInput;
          if (
            effectiveCap &&
            shouldProactivelyCompact({
              systemPrompt: tempPacket.systemPrompt,
              history: workingHistory,
              userInput: activeUserInput,
              memoryPreviewBlock: tempPacket.memoryPreviewBlock,
              tools: tempPacket.tools,
              capTokens: effectiveCap,
            })
          ) {
            const compaction = await compactContext({
              history: workingHistory,
              systemPrompt: tempPacket.systemPrompt,
              userInput: activeUserInput,
              memoryPreviewBlock: tempPacket.memoryPreviewBlock,
              tools: tempPacket.tools,
              capTokens: effectiveCap,
              workspaceId: packet.workspaceId,
              channelId: packet.channelId,
              modelConfig,
              abortSignal: ctx.signal ?? packet.abortSignal,
            });
            if (compaction.usage) {
              addUsage(totalUsage, compaction.usage as CacheableTokenUsage);
            }
            if (compaction.compacted) {
              workingHistory = compaction.history;
              reactiveCompactionState = {
                baseRawCount: lastRawNonSystemCount,
                compactedHistory: compaction.history,
              };
            }
          }

          const budgeted = enforcePerIterationBudget(
            { ...tempPacket, history: workingHistory },
            {
              dropMemoryPreview: ctx.step > 1,
              iterationIndex: ctx.step,
            },
          );
          return [...systemMsgs, ...budgeted.history.map(historyToPiMessage)];
        },
        executeToolBatch: async (calls, ctx) => {
          if (doomLoopGuard) {
            const planned = calls
              .filter((c) => !(c.id && completedIds.has(c.id)))
              .map((c) => ({ toolName: c.name, args: c.arguments ?? {} }));
            if (planned.length > 0) {
              const preCheck = doomLoopGuard.evaluateBeforeBatch(planned);
              if (preCheck.action === 'halt') {
                detectedLoop = {
                  toolName: preCheck.toolName,
                  reason: preCheck.reason,
                  repeatCount: preCheck.repeatCount,
                };
                throw new Error('CROWDOS_DOOM_LOOP_DETECTED');
              }
            }
          }

          const toExecuteIndices: number[] = [];
          const skippedIndices = new Set<number>();
          for (let idx = 0; idx < calls.length; idx++) {
            const call = calls[idx];
            if (call.id && completedIds.has(call.id)) {
              skippedIndices.add(idx);
            } else {
              toExecuteIndices.push(idx);
            }
          }

          const batchCalls = toExecuteIndices.map((idx) => {
            const call = calls[idx];
            const args = { ...(call.arguments ?? {}) };
            if (call.name === 'open_memory' || call.name === 'remember') {
              if (!args.agent_id) args.agent_id = packet.agentId;
              if (!args.channel_id) args.channel_id = packet.channelId;
            }
            return { toolId: call.name, args, callId: call.id };
          });

          const batchResults = batchCalls.length > 0
            ? await toolsGate.executeBatch(packet.agentId, batchCalls, {
                channelId: packet.channelId,
                workspaceId: packet.workspaceId,
                abortSignal: ctx.signal ?? packet.abortSignal,
                runId: packet.runId,
                broker,
                stateless: isStateless,
              })
            : [];

          const results: AgentToolExecResult[] = new Array(calls.length);
          let batchCursor = 0;
          for (let i = 0; i < calls.length; i++) {
            const call = calls[i];
            if (skippedIndices.has(i)) {
              results[i] = {
                success: true,
                output: `[resumed] tool call ${call.id} previously completed — skipped re-execution`,
                durationMs: 0,
              };
              continue;
            }

            const res = batchResults[batchCursor++];
            results[i] = res;

            for (const art of res.artifacts ?? []) {
              const meta = (art.metadata ?? {}) as Record<string, unknown>;
              producedArtifacts.push({
                id: String(meta.artifactId ?? 'unpersisted'),
                type: art.type,
                persisted: Boolean(meta.persisted),
              });
            }

            const rawOutcome = res.success ? res.output : `Error: ${res.error}`;
            const formatted = await formatToolOutputWithSpillover({
              output: rawOutcome,
              workspaceId: packet.workspaceId,
              runId: packet.runId,
              callId: call.id,
            });
            let outcomeStr = formatted.content;
            const truncated = formatted.truncated;

            if (doomLoopGuard) {
              const postCheck = doomLoopGuard.recordAfterCall(
                { toolName: call.name, args: call.arguments ?? {} },
                { success: res.success, error: res.error, output: res.output },
              );
              if (postCheck.action === 'nudge') {
                outcomeStr += postCheck.nudgeText;
              } else if (postCheck.action === 'halt') {
                detectedLoop = {
                  toolName: postCheck.toolName,
                  reason: postCheck.reason,
                  repeatCount: postCheck.repeatCount,
                };
              }
            }

            if (call.id) {
              preformattedOutputs.set(call.id, { content: outcomeStr, truncated });
            }

            const seq = await this.kernel.persistMessage(
              broker,
              packet.channelId,
              packet.agentId,
              packet.agentName,
              packet.authorityLevel,
              `🛠️ [Tool Result: ${call.name}]\n${outcomeStr}`,
              true,
              packet.runId ? { runId: packet.runId } : undefined,
              [{
                name: call.name,
                args: call.arguments,
                result: outcomeStr,
                truncated,
                durationMs: res.durationMs ?? null,
                callId: call.id ?? null,
              }],
              packet.workspaceId
            );

            if (packet.runId && call.id) {
              void (async () => {
                try {
                  const { runsGate } = await import('../../Runs/runs-gate.js');
                  await runsGate.touchCheckpoint(
                    packet.runId as string,
                    seq > 0
                      ? { watermarkSeq: seq, completedCallIds: [call.id] }
                      : { completedCallIds: [call.id] },
                    packet.workspaceId
                  );
                } catch (e) {
                  console.warn(`[CodingRuntime] checkpoint touch failed for ${call.id}:`, (e as Error)?.message || e);
                }
              })();
            }

            if (detectedLoop) {
              throw new Error('CROWDOS_DOOM_LOOP_DETECTED');
            }
          }

          return results;
        },
        formatToolOutput: (result, call) => {
          if (call?.id) {
            const cached = preformattedOutputs.get(call.id);
            if (cached) {
              preformattedOutputs.delete(call.id);
              return cached;
            }
          }
          const raw = result.success ? result.output : `ERROR: ${result.error || 'Tool execution failed'}`;
          return clampToolOutputSync(raw);
        },
      });

      // Prompt session and stream events to broker (CAN-1: run signal plumbed in)
      const stream = session.prompt(packet.userInput, packet.abortSignal);

      activeBridge = PiEventBridge.pipeToBroker(stream, {
        agentId: packet.agentId,
        agentName: packet.agentName,
        channelId: packet.channelId,
        workspaceId: packet.workspaceId,
        broker,
        runId: packet.runId ?? null,
        streamTurnId: packet.streamTurnId ?? packet.requestId,
      });

      const { finalContent, finalThoughts, usage } = await activeBridge.waitForCompletion();
      const rawBestUsage = totalUsage.totalTokens >= usage.totalTokens ? totalUsage : usage;
      const bestUsage = mergeCacheUsage(rawBestUsage, totalUsage);

      if (packet.abortSignal?.aborted) {
        try {
          await this.kernel.setAgentStatus(broker, packet.agentId, 'idle');
        } catch {}
        return {
          requestId: packet.requestId,
          agentId: packet.agentId,
          channelId: packet.channelId,
          finalResponse: '',
          toolCalls: activeBridge.toolCallRecords,
          artifacts: producedArtifacts,
          runtimeEvents: activeBridge.runtimeEvents,
          usage: bestUsage,
          status: 'cancelled',
        };
      }

      // Persist thoughts if present
      if (finalThoughts) {
        await this.kernel.persistMessage(
          broker,
          packet.channelId,
          packet.agentId,
          packet.agentName,
          packet.authorityLevel,
          finalThoughts,
          true,
          packet.runId ? { runId: packet.runId } : undefined,
          undefined,
          packet.workspaceId
        );

        if (!this.stateless && packet.authorityLevel !== 3) {
          const { hook, brief: cleanBrief } = this.summarizeThoughts(finalThoughts);
          this.writeReflectionNoteAsync({
            agentId: packet.agentId,
            channelId: packet.channelId,
            workspaceId: packet.workspaceId,
            authorityLevel: packet.authorityLevel,
            importanceScore: 0.7,
            hook,
            brief: cleanBrief,
            observed: `Coding execution completed for task: "${packet.userInput.slice(0, 100)}"`,
            interpreted: finalThoughts.trim(),
            futureRelevance: 'Retain code modifications and architecture context for future implementation sessions.',
          });
        }
      }

      // Guarantee non-empty final response (matching AgenticRuntime)
      const responseToPersist = finalContent && finalContent.trim().length > 0
        ? finalContent
        : (finalThoughts
            ? `*Internal reasoning concluded without direct output:*\n\n${finalThoughts}`
            : 'Task completed with no direct output.');

      // Persist final user-facing response message in DB
      await this.kernel.persistMessage(
        broker,
        packet.channelId,
        packet.agentId,
        packet.agentName,
        packet.authorityLevel,
        responseToPersist,
        false,
        this.buildFinalMessageMetadata(packet),
        undefined,
        packet.workspaceId
      );

      await this.kernel.setAgentStatus(broker, packet.agentId, 'idle');

      return {
        requestId: packet.requestId,
        agentId: packet.agentId,
        channelId: packet.channelId,
        finalResponse: responseToPersist,
        toolCalls: activeBridge.toolCallRecords,
        // §26: the files/diffs this run wrote, reported rather than left for
        // the caller to re-discover by querying artifacts by run.
        artifacts: producedArtifacts,
        runtimeEvents: activeBridge.runtimeEvents,
        usage: bestUsage,
        status: 'completed',
      };
    } catch (err) {
      console.error('[CodingRuntime] Execution Error:', err);
      try {
        await this.kernel.setAgentStatus(broker, packet.agentId, 'idle');
      } catch {}

      const errWithMeta = err as { usage?: CacheableTokenUsage; stopReason?: string; name?: string; message?: string };
      const rawBestUsage = errWithMeta?.usage && errWithMeta.usage.totalTokens > totalUsage.totalTokens
        ? errWithMeta.usage
        : totalUsage;
      const bestUsage = mergeCacheUsage(rawBestUsage, totalUsage);

      if (detectedLoop) {
        const loopInfo = detectedLoop as { toolName: string; reason: string; repeatCount: number };
        const runtimeEvents = [
          ...(activeBridge?.runtimeEvents ?? []),
          this.kernel.buildEvent('loop:detected', {
            agentId: packet.agentId,
            channelId: packet.channelId,
            toolName: loopInfo.toolName,
            reason: loopInfo.reason,
            repeatCount: loopInfo.repeatCount,
          }),
        ];
        return {
          requestId: packet.requestId,
          agentId: packet.agentId,
          channelId: packet.channelId,
          finalResponse: loopInfo.reason,
          toolCalls: activeBridge?.toolCallRecords ?? [],
          artifacts: producedArtifacts,
          runtimeEvents,
          usage: bestUsage,
          status: 'loop_detected',
        };
      }

      const isAbort =
        packet.abortSignal?.aborted === true ||
        errWithMeta?.name === 'AgentAbortError' ||
        errWithMeta?.stopReason === 'aborted' ||
        (err instanceof Error && (err.name === 'AbortError' || err.name === 'ProviderAbortError' || /abort/i.test(err.message)));

      if (isAbort) {
        return {
          requestId: packet.requestId,
          agentId: packet.agentId,
          channelId: packet.channelId,
          finalResponse: '',
          toolCalls: activeBridge?.toolCallRecords ?? [],
          artifacts: producedArtifacts,
          runtimeEvents: activeBridge?.runtimeEvents ?? [],
          usage: bestUsage,
          status: 'cancelled',
        };
      }

      return await this.buildFailedResult(packet, err, broker, bestUsage);
    } finally {
      clearToolExpansions(packet.runId ?? null);
    }
  }
}
