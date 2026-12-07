import type { PiMessage, PiModelConfig, PiModelAdapter } from '../ai/types.js';
import type { AgentLoopOptions, AgentTool } from '../agent/types.js';
import { runAgentLoop } from '../agent/agent-loop.js';
import { EventStream } from '../agent/event-stream.js';
import { compactHistory, type CompactionConfig } from './compaction.js';

export type AgentPromptOptions = Partial<
  Pick<
    AgentLoopOptions,
    | 'maxSteps'
    | 'abortSignal'
    | 'resolveTools'
    | 'transformContext'
    | 'executeToolBatch'
    | 'formatToolOutput'
    | 'getSteeringMessages'
  >
>;

export interface AgentSessionOptions {
  sessionId: string;
  modelConfig: PiModelConfig;
  modelAdapter: PiModelAdapter;
  systemPrompt?: string;
  tools?: AgentTool[];
  initialHistory?: PiMessage[];
  compactionConfig?: CompactionConfig;
  maxSteps?: number;
  resolveTools?: AgentLoopOptions['resolveTools'];
  transformContext?: AgentLoopOptions['transformContext'];
  executeToolBatch?: AgentLoopOptions['executeToolBatch'];
  formatToolOutput?: AgentLoopOptions['formatToolOutput'];
  getSteeringMessages?: AgentLoopOptions['getSteeringMessages'];
}

export class AgentSession {
  readonly sessionId: string;
  private modelConfig: PiModelConfig;
  private modelAdapter: PiModelAdapter;
  private systemPrompt: string;
  private history: PiMessage[] = [];
  private tools: Map<string, AgentTool> = new Map();
  private compactionConfig?: CompactionConfig;
  private maxSteps?: number;
  private resolveTools?: AgentLoopOptions['resolveTools'];
  private transformContext?: AgentLoopOptions['transformContext'];
  private executeToolBatch?: AgentLoopOptions['executeToolBatch'];
  private formatToolOutput?: AgentLoopOptions['formatToolOutput'];
  private getSteeringMessages?: AgentLoopOptions['getSteeringMessages'];

  constructor(options: AgentSessionOptions) {
    this.sessionId = options.sessionId;
    this.modelConfig = options.modelConfig;
    this.modelAdapter = options.modelAdapter;
    this.systemPrompt = options.systemPrompt || '';
    if (options.initialHistory) {
      this.history = [...options.initialHistory];
    }
    if (options.tools) {
      for (const t of options.tools) {
        this.tools.set(t.name, t);
      }
    }
    this.compactionConfig = options.compactionConfig;
    this.maxSteps = options.maxSteps;
    this.resolveTools = options.resolveTools;
    this.transformContext = options.transformContext;
    this.executeToolBatch = options.executeToolBatch;
    this.formatToolOutput = options.formatToolOutput;
    this.getSteeringMessages = options.getSteeringMessages;
  }

  registerTool(tool: AgentTool): void {
    this.tools.set(tool.name, tool);
  }

  unregisterTool(toolName: string): void {
    this.tools.delete(toolName);
  }

  getTools(): AgentTool[] {
    return Array.from(this.tools.values());
  }

  getHistory(): PiMessage[] {
    return [...this.history];
  }

  setSystemPrompt(prompt: string): void {
    this.systemPrompt = prompt;
  }

  updateModelConfig(config: Partial<PiModelConfig>): void {
    this.modelConfig = { ...this.modelConfig, ...config };
  }

  prompt(userInput: string, abortSignalOrOptions?: AbortSignal | AgentPromptOptions): EventStream {
    // Compact history if necessary
    const { messages: compactedHistory } = compactHistory(this.history, this.compactionConfig);
    this.history = compactedHistory;

    const isSignal =
      abortSignalOrOptions != null &&
      typeof abortSignalOrOptions === 'object' &&
      'aborted' in abortSignalOrOptions;
    const opts: AgentPromptOptions = isSignal
      ? { abortSignal: abortSignalOrOptions as AbortSignal }
      : (abortSignalOrOptions as AgentPromptOptions | undefined) ?? {};

    const stream = runAgentLoop({
      modelConfig: this.modelConfig,
      modelAdapter: this.modelAdapter,
      systemPrompt: this.systemPrompt,
      history: this.history,
      userInput,
      tools: this.getTools(),
      maxSteps: opts.maxSteps ?? this.maxSteps,
      abortSignal: opts.abortSignal,
      resolveTools: opts.resolveTools ?? this.resolveTools,
      transformContext: opts.transformContext ?? this.transformContext,
      executeToolBatch: opts.executeToolBatch ?? this.executeToolBatch,
      formatToolOutput: opts.formatToolOutput ?? this.formatToolOutput,
      getSteeringMessages: opts.getSteeringMessages ?? this.getSteeringMessages,
    });

    // Track completed turn in session history
    stream.on((event) => {
      if (event.type === 'agent_end') {
        this.history.push({ role: 'user', content: userInput });
        this.history.push({
          role: 'assistant',
          content: event.content || '',
          thoughts: event.thoughts,
        });
      }
    });

    return stream;
  }
}
