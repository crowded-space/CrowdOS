import type {
  AgentLoopOptions,
  AgentStopReason,
  AgentTool,
  AgentToolExecResult,
} from './types.js';
import { AgentAbortError } from './types.js';
import type { PiMessage, PiToolSchema, PiToolCall, PiLLMResponse } from '../ai/types.js';
import { EventStream } from './event-stream.js';

export function runAgentLoop(options: AgentLoopOptions): EventStream {
  const stream = new EventStream();

  (async () => {
    const {
      modelConfig,
      modelAdapter,
      systemPrompt,
      history,
      userInput,
      tools,
      maxSteps = 15,
      abortSignal,
      resolveTools,
      transformContext,
      executeToolBatch,
      formatToolOutput,
      getSteeringMessages,
    } = options;

    const messages: PiMessage[] = [];

    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }

    if (history && history.length > 0) {
      messages.push(...history);
    }

    messages.push({ role: 'user', content: userInput });

    stream.emit({
      type: 'agent_start',
      timestamp: Date.now(),
      data: { model: modelConfig.modelName, provider: modelConfig.provider },
    });

    let step = 0;
    let finalContent = '';
    let finalThoughts = '';
    let exitedNormally = false;
    let stopReason: AgentStopReason = 'completed';
    const totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

    const accumulateUsage = (usage?: PiLLMResponse['usage']): void => {
      if (!usage) return;
      totalUsage.promptTokens += usage.promptTokens || 0;
      totalUsage.completionTokens += usage.completionTokens || 0;
      totalUsage.totalTokens += usage.totalTokens || (usage.promptTokens || 0) + (usage.completionTokens || 0);
    };

    const formatResult = (
      result: AgentToolExecResult,
      call: PiToolCall
    ): { content: string; truncated: boolean } => {
      if (formatToolOutput) {
        const formatted = formatToolOutput(result, call);
        if (typeof formatted === 'string') {
          return { content: formatted, truncated: Boolean(result.truncated) };
        }
        return { content: formatted.content, truncated: formatted.truncated };
      }
      return {
        content: result.success ? result.output : `ERROR: ${result.error || 'Tool execution failed'}`,
        truncated: Boolean(result.truncated),
      };
    };

    try {
      while (step < maxSteps) {
        if (abortSignal?.aborted) {
          throw new AgentAbortError('Agent execution aborted by user or timeout.', abortSignal);
        }

        step++;

        if (getSteeringMessages) {
          const steering = await getSteeringMessages({ step, messages, signal: abortSignal });
          if (steering && steering.length > 0) {
            messages.push(...steering);
          }
        }

        stream.emit({
          type: 'turn_start',
          timestamp: Date.now(),
          step,
        });

        const activeTools: AgentTool[] = resolveTools
          ? await resolveTools({ step, currentTools: tools })
          : tools;

        const toolSchemas: PiToolSchema[] = activeTools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        }));
        const toolMap = new Map(activeTools.map((t) => [t.name, t]));

        const callMessages: PiMessage[] = transformContext
          ? [...(await transformContext(messages, { step, tools: toolSchemas, signal: abortSignal }))]
          : messages;

        let stepThoughts = '';
        let stepContent = '';

        const response = await modelAdapter(
          modelConfig,
          callMessages,
          toolSchemas,
          (chunk) => {
            if (chunk.isThoughts && chunk.content) {
              stepThoughts += chunk.content;
              stream.emit({
                type: 'thought_delta',
                timestamp: Date.now(),
                step,
                content: chunk.content,
              });
            } else if (chunk.content) {
              stepContent += chunk.content;
              stream.emit({
                type: 'message_delta',
                timestamp: Date.now(),
                step,
                content: chunk.content,
              });
            }
          },
          abortSignal
        );

        accumulateUsage(response.usage);
        finalContent = response.content || stepContent;
        if (response.thoughts) {
          finalThoughts = response.thoughts;
        } else if (stepThoughts) {
          finalThoughts = stepThoughts;
        }

        // Check if there are tool calls
        if (response.toolCalls && response.toolCalls.length > 0) {
          const calls: PiToolCall[] = response.toolCalls.map((tc, idx) => ({
            ...tc,
            id: tc.id || `call_${step}_${idx}`,
          }));

          // Record assistant message with tool calls & provider reasoning continuity
          messages.push({
            role: 'assistant',
            content: response.content || '',
            thoughts: response.thoughts,
            toolCalls: calls,
            ...(response.thinkingBlocks !== undefined ? { thinkingBlocks: response.thinkingBlocks } : {}),
            ...(response.reasoningItems !== undefined ? { reasoningItems: response.reasoningItems } : {}),
          });

          if (abortSignal?.aborted) {
            throw new AgentAbortError('Agent execution aborted during tool execution.', abortSignal);
          }

          for (const call of calls) {
            stream.emit({
              type: 'tool_call_start',
              timestamp: Date.now(),
              step,
              toolCall: call,
            });
          }

          const results: AgentToolExecResult[] = new Array(calls.length);
          const validCalls: PiToolCall[] = [];
          const validIndices: number[] = [];

          for (let i = 0; i < calls.length; i++) {
            const call = calls[i];
            if (call.parseError) {
              results[i] = {
                success: false,
                output: '',
                error: `Malformed JSON arguments for tool "${call.name}": ${call.parseError}. Re-emit valid JSON matching the tool schema.`,
                durationMs: 0,
              };
            } else {
              validCalls.push(call);
              validIndices.push(i);
            }
          }

          if (validCalls.length > 0) {
            let validResults: AgentToolExecResult[];
            if (executeToolBatch) {
              if (abortSignal?.aborted) {
                throw new AgentAbortError('Agent execution aborted during tool execution.', abortSignal);
              }
              validResults = await executeToolBatch(validCalls, { step, signal: abortSignal });
            } else {
              validResults = [];
              for (const call of validCalls) {
                if (abortSignal?.aborted) {
                  throw new AgentAbortError('Agent execution aborted during tool execution.', abortSignal);
                }
                const startTime = Date.now();
                const tool = toolMap.get(call.name);
                if (!tool) {
                  validResults.push({
                    success: false,
                    output: '',
                    error: `Tool "${call.name}" is not authorized or not found.`,
                    durationMs: 0,
                  });
                } else {
                  try {
                    const res = await tool.execute(call.arguments, abortSignal);
                    validResults.push({
                      ...res,
                      durationMs: res.durationMs ?? Date.now() - startTime,
                    });
                  } catch (err: any) {
                    if (err instanceof AgentAbortError) throw err;
                    validResults.push({
                      success: false,
                      output: '',
                      error: String(err?.message || err),
                      durationMs: Date.now() - startTime,
                    });
                  }
                }
              }
            }

            for (let j = 0; j < validIndices.length; j++) {
              results[validIndices[j]] = validResults[j];
            }
          }

          for (let i = 0; i < calls.length; i++) {
            const call = calls[i];
            const toolResult = results[i];
            const formatted = formatResult(toolResult, call);

            stream.emit({
              type: 'tool_call_end',
              timestamp: Date.now(),
              step,
              toolResult: {
                id: call.id,
                name: call.name,
                success: toolResult.success,
                output: toolResult.success ? formatted.content : toolResult.output,
                error: toolResult.error,
                durationMs: toolResult.durationMs ?? 0,
                truncated: formatted.truncated,
                artifacts: toolResult.artifacts,
              },
            });

            messages.push({
              role: 'tool',
              toolCallId: call.id,
              name: call.name,
              content: formatted.content,
            });
          }

          stream.emit({
            type: 'turn_end',
            timestamp: Date.now(),
            step,
            usage: { ...totalUsage },
            finishReason: response.finishReason,
          });

          // Continue next turn to let model interpret tool results
          continue;
        }

        // No tool calls -> model finished
        exitedNormally = true;
        stopReason = response.finishReason === 'max_tokens' ? 'max_tokens' : 'completed';

        stream.emit({
          type: 'turn_end',
          timestamp: Date.now(),
          step,
          usage: { ...totalUsage },
          finishReason: response.finishReason,
        });

        stream.emit({
          type: 'turn_complete',
          timestamp: Date.now(),
          step,
          content: finalContent,
          thoughts: finalThoughts,
          usage: { ...totalUsage },
          stopReason,
        });

        break;
      }

      if (!exitedNormally) {
        stopReason = 'max_steps';
      }

      stream.emit({
        type: 'agent_end',
        timestamp: Date.now(),
        content: finalContent,
        thoughts: finalThoughts,
        usage: { ...totalUsage },
        stopReason,
      });
    } catch (err: any) {
      const isAbort = Boolean(
        abortSignal?.aborted ||
          err instanceof AgentAbortError ||
          err?.name === 'AbortError' ||
          err?.name === 'ProviderAbortError'
      );
      stream.emit({
        type: 'error',
        timestamp: Date.now(),
        error: String(err?.message || err),
        stopReason: isAbort ? 'aborted' : 'error',
        usage: { ...totalUsage },
      });
    }
  })();

  return stream;
}
