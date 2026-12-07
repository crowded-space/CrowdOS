export type ToolSourceType = 'native' | 'dynamic' | 'mcp' | 'openapi';
export type ToolDangerLevel = 'safe' | 'moderate' | 'dangerous';
export type ToolEffectClass = 'read' | 'write' | 'side-effect';

export class ToolTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolTimeoutError';
  }
}

export interface ToolParameterSchema {
  type: 'object';
  properties: Record<string, {
    type?: string;
    description?: string;
    enum?: string[];
    items?: Record<string, unknown> | any;
    default?: unknown;
    [k: string]: any;
  } | any>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolExecutionContext {
  agentId: string;
  channelId: string;
  workspaceId: string;
  actorId?: string;
  authorityLevel?: number;
  abortSignal?: AbortSignal;
  runId?: string | null;
  /** Tool call correlation id for live tool:output_delta streaming. */
  callId?: string;
  /** Optional EventBroker reference for live ephemeral tool output deltas. */
  broker?: unknown;
  /**
   * §31 stateless worker: true when this call runs inside a task-scoped worker
   * that must not accumulate private memory between tasks. Memory WRITES are
   * refused at the executor (the same place every other tool authorization is
   * enforced) rather than only being suppressed at the reflection path.
   */
  stateless?: boolean;
  logger?: {
    info: (msg: string, meta?: unknown) => void;
    warn: (msg: string, meta?: unknown) => void;
    error: (msg: string, meta?: unknown) => void;
  };
}

export interface ToolResult {
  success: boolean;
  output: string;
  error?: string;
  artifacts?: Array<{
    type: string;
    path: string;
    mimeType?: string;
    metadata?: Record<string, unknown>;
  }>;
  durationMs?: number;
}

export interface ToolDefinition {
  id: string;
  name: string;
  displayName: string;
  description: string;
  category: string;
  sourceType: ToolSourceType;
  sourceId?: string;
  parameters: ToolParameterSchema;
  dangerLevel: ToolDangerLevel;
  /** PERF-8 static read/write classifier: omit to fall back to the name-based map (unknown → 'write'). */
  effectClass?: ToolEffectClass;
  authLevelRequired?: number;
  timeoutMs?: number;
  handler: (args: Record<string, any>, ctx: ToolExecutionContext) => Promise<ToolResult>;
}
