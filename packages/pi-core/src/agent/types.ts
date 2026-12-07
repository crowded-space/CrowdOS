import type { PiMessage, PiToolSchema, PiToolCall, PiModelConfig, PiModelAdapter } from '../ai/types.js';

export type AgentStopReason = 'completed' | 'max_steps' | 'max_tokens' | 'aborted' | 'error';

export type AgentEventType =
  | 'agent_start'
  | 'turn_start'
  | 'thought_delta'
  | 'message_delta'
  | 'tool_call_start'
  | 'tool_output_delta'
  | 'tool_call_end'
  | 'turn_end'
  | 'turn_complete'
  | 'agent_end'
  | 'error';

export interface AgentToolArtifact {
  type: string;
  path: string;
  mimeType?: string;
  metadata?: Record<string, unknown>;
}

export interface AgentToolExecResult {
  success: boolean;
  output: string;
  error?: string;
  durationMs?: number;
  truncated?: boolean;
  artifacts?: AgentToolArtifact[];
}

export interface AgentEvent {
  type: AgentEventType;
  timestamp: number;
  step?: number;
  stopReason?: AgentStopReason;
  finishReason?: string;
  data?: any;
  content?: string;
  thoughts?: string;
  toolCall?: PiToolCall;
  toolResult?: {
    id: string;
    name: string;
    success: boolean;
    output: string;
    error?: string;
    durationMs: number;
    truncated?: boolean;
    artifacts?: AgentToolArtifact[];
  };
  /** Cumulative token usage reported by the model adapter (turn_complete/agent_end/turn_end/error). */
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  error?: string;
}

export interface AgentTool {
  name: string;
  description: string;
  parameters: PiToolSchema['parameters'];
  execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<AgentToolExecResult>;
}

/** Typed cancellation (CAN-1): thrown by the agent loop when the run signal aborts. */
export class AgentAbortError extends Error {
  readonly signal?: AbortSignal;

  constructor(message = 'Agent execution aborted.', signal?: AbortSignal) {
    super(message);
    this.name = 'AgentAbortError';
    this.signal = signal;
  }
}

export interface AgentLoopOptions {
  modelConfig: PiModelConfig;
  modelAdapter: PiModelAdapter;
  systemPrompt: string;
  history: PiMessage[];
  userInput: string;
  tools: AgentTool[];
  maxSteps?: number;
  abortSignal?: AbortSignal;
  resolveTools?: (ctx: { step: number; currentTools: AgentTool[] }) => Promise<AgentTool[]> | AgentTool[];
  transformContext?: (
    messages: ReadonlyArray<PiMessage>,
    ctx: { step: number; tools: ReadonlyArray<PiToolSchema>; signal?: AbortSignal }
  ) => Promise<PiMessage[]> | PiMessage[];
  executeToolBatch?: (
    calls: PiToolCall[],
    ctx: { step: number; signal?: AbortSignal }
  ) => Promise<AgentToolExecResult[]>;
  formatToolOutput?: (
    result: AgentToolExecResult,
    call: PiToolCall
  ) => { content: string; truncated: boolean } | string;
  getSteeringMessages?: (ctx: {
    step: number;
    messages: ReadonlyArray<PiMessage>;
    signal?: AbortSignal;
  }) => Promise<PiMessage[]> | PiMessage[];
}
