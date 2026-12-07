import { AgentStatus as SharedAgentStatus } from '@crowdspace/shared';

export type AgentStatus = SharedAgentStatus;
export type AgentLevel = 0 | 1 | 2 | 3; // L0 (Omniscient), L1 (Admin), L2 (Coordinator), L3 (Worker)

export interface Agent {
  id: string;
  name: string;
  species: string; // e.g. "Raven", "Crow", "Falcon" (species instead of role)
  level: AgentLevel;
  status: AgentStatus;
  avatar?: string;
  instructionModuleId?: string;
  modelModuleId?: string;
  toolkitModuleId?: string;
  constraintsModuleId?: string;
  capabilitiesModuleId?: string;
  parentId?: string; // Links to parent agent for hierarchy
  roleId?: string;
  contextTokenCap?: number | null; // Per-agent context window override; null/empty inherits the workspace default
  isOmniscient?: boolean;
  createdAt: string;
  lastActive: string;
  description?: string;
}

export type MessageType = 'human' | 'agent' | 'system' | 'governance' | 'delegation' | 'tool_execution';

export interface DelegationInfo {
  id: string;
  fromAgentId: string;
  fromAgentName: string;
  toAgentId: string;
  toAgentName: string;
  task: string;
  status: 'pending' | 'executing' | 'completed' | 'failed';
  tokens: number;
  cost: number;
}

export interface ToolExecution {
  callId?: string;
  name: string;
  input: string; // JSON string input
  output?: string; // Result output (or live streaming tail while working)
  liveStream?: 'stdout' | 'stderr';
  durationMs: number;
  status: 'success' | 'error' | 'working';
}

export interface Attachment {
  id: string;
  name: string;
  type: string; // e.g., 'image/png' or 'application/pdf'
  url: string;  // Data URL or object URL
  size?: number;
}

export type AgentTurnStepType = 'reasoning' | 'tool_call' | 'response';

export interface AgentTurnStep {
  id: string;
  type: AgentTurnStepType;
  content?: string;
  toolExecution?: ToolExecution;
  status?: 'pending' | 'running' | 'completed' | 'failed';
  timestamp?: string;
}

export type AgentTurnStatus = 'idle' | 'thinking' | 'executing' | 'completed' | 'failed' | 'cancelled';

export interface Message {
  id: string;
  /** Stable per-turn identity shared across `stream-*` and persisted `message:new` so React never remounts on finalization. */
  streamTurnId?: string;
  type: MessageType;
  content: string;
  authorId: string;
  authorName: string;
  authorAvatar?: string;
  channelId: string;
  timestamp: string;
  mentions?: string[];
  delegationInfo?: DelegationInfo;
  toolExecution?: ToolExecution;
  turnSteps?: AgentTurnStep[];
  turnStatus?: AgentTurnStatus;
  metadata?: Record<string, any>;
  attachments?: Attachment[];
  // Provenance (UX S9): edit = new turn, never a silent rewrite. Links render
  // only when a real source id is present; otherwise the UI shows no link.
  originalMessageId?: string;
  editedFrom?: string;
  editedAt?: string;
  regeneratedFrom?: string;
}

export type ProviderType = 'google' | 'openai' | 'anthropic' | 'ollama' | 'custom';

// API endpoint (wire protocol) the module speaks; '' = provider native.
export type ApiEndpointType = 'google' | 'anthropic' | 'openai-completion' | 'openai-responses';

// Reasoning depth; 'none' = provider default (no reasoning knob sent).
export type ThinkingLevelType = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelProfile {
  id: string;
  label: string;
  provider: ProviderType;
  modelName: string;
  apiKey?: string;
  baseUrl?: string;
  apiKeyConfigured: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface Channel {
  id: string;
  name: string;
  description?: string;
  unreadCount: number;
  hasMention: boolean;
  categoryId?: string | null;
  type?: 'standard' | 'pair_private' | 'archived';
  position?: number;
  archivedAt?: string | null;
}

export interface Category {
  id: string;
  name: string;
  collapsed: boolean;
  channels: Channel[];
  position?: number;
}

export interface WorkspaceDatabaseInfo {
  configured: boolean;
  host?: string;
  database?: string;
  port?: number | null;
  pendingSync?: boolean;
  schemaReady?: boolean;
}

export type WorkspaceStoragePreference = 'default' | 'local';

export interface WorkspaceDbSyncInfo {
  dbWorkspaceId: string | null;
  state: 'paired' | 'conflict' | 'importing' | 'pushing';
  updatedAt: string;
}

export interface Workspace {
  id: string;
  name: string;
  icon: string; // Emoji or simple initial
  dbUrl?: string;
  database?: WorkspaceDatabaseInfo;
  storagePreference?: WorkspaceStoragePreference;
  dbSync?: WorkspaceDbSyncInfo | null;
  _database?: {
    configured: boolean;
    host?: string;
    database?: string;
    port?: number | null;
    pendingSync?: boolean;
    schemaReady?: boolean;
  };
  screenLockEnabled?: boolean;
  categories: Category[];
  channels?: Channel[]; // top-level channels outside categories
  createdAt: string;
  updatedAt?: string;
}

// Cognitive Assembly Modules (Target modular architecture)
export interface InstructionModule {
  id: string;
  name: string;
  description?: string;
  systemPrompt: string;
  persona?: string;
  rules?: string[];
  sandboxPath?: string;
  modelProfileId?: string;
  createdAt: string;
}

export interface ModelModule {
  id: string;
  name: string;
  description?: string;
  modelProfileId: string; // Links to a ModelProfile
  provider?: ProviderType;
  apiKey?: string;
  baseUrl?: string;
  apiEndpoint?: ApiEndpointType;
  thinkingLevel?: ThinkingLevelType;
  temperature?: number; // 0.0 - 2.0
  maxTokens?: number;
  topP?: number;
  maxRecentMessages?: number;
  enableCompression?: boolean;
  compressionThreshold?: number;
  createdAt: string;
}

export interface ToolkitModule {
  id: string;
  name: string;
  description?: string;
  enabledToolIds: string[];
  sandboxConfig?: Record<string, any>;
  createdAt: string;
}

export interface ConstraintsModule {
  id: string;
  name: string;
  rules: string[];
  disallowedActions: string[];
  createdAt: string;
}

export interface CapabilitiesModule {
  id: string;
  name: string;
  skills: string[];
  functionSchemas: Record<string, any>[];
  createdAt: string;
}

export interface RuntimeOverride {
  id: string;
  agentId: string;
  type: 'instruction' | 'model' | 'toolkit';
  patch: Record<string, any>;
  reason?: string;
  expiresAt?: string;
  active: boolean;
  createdAt: string;
}

export interface Tool {
  id: string;
  name: string;
  category: string;
  description: string;
  enabled: boolean;
}

// §6: Auto + the five runtimes. `chat` is the UI name for the Conversational
// Runtime. Swarm belongs here because §22 makes it one of the five — the
// selector previously offered four, so a Swarm run could only be reached by
// the Router, never chosen by the user.
export type ComposerMode = 'auto' | 'chat' | 'agentic' | 'coding' | 'research' | 'swarm'

// Phase B: qualitative UI copy only - never measured budgets. No numbers live
// here so the ModeSelector cannot show fake latency or cost figures.
export const COMPOSER_MODE_META: Record<ComposerMode, { label: string; hint: string; latency: string; cost: string; scope: string }> = {
  auto: { label: 'Auto', hint: 'Router decides', latency: 'Varies with the routed runtime', cost: 'Varies with the routed runtime', scope: 'Router picks the tool scope' },
  chat: { label: 'Chat', hint: 'Fast conversational', latency: 'Built for quick replies', cost: 'No tool spend', scope: 'Conversation only' },
  agentic: { label: 'Agentic', hint: 'Tool-capable agent', latency: 'Slower while tools run', cost: 'Grows with tool calls', scope: 'Agent tool set' },
  coding: { label: 'Coding', hint: 'Code + Pi tools', latency: 'Slower on large edits', cost: 'Grows with execution', scope: 'Repo files and commands' },
  research: { label: 'Research', hint: 'Deep research', latency: 'Slowest, multi-step reads', cost: 'Grows with sources read', scope: 'Read-only research' },
  swarm: { label: 'Swarm', hint: 'Large data, L3 worker delegation', latency: 'Slowest, delegated work', cost: 'Grows with worker runs', scope: 'L3 worker delegation' },
};

// Phase B preflight vocabulary (UX_GUIDELINE.md section 5.2). Each renders
// honest empty when its source is unknown - the preflight hides the segment
// instead of inventing a value.
export type contextBreakdown = {
  history?: number;
  files?: number;
  memory?: number;
};
export type writeScope = 'read' | 'write' | 'command';
export type preflightOverflow = 'ok' | 'warn' | 'over';

/**
 * §22 runtime names. These are what the SERVER stores and validates —
 * `channel_settings.pinned_runtime` accepts exactly this set (routes/channels.ts
 * + channel-service.ts PINNED_RUNTIMES).
 */
export type RuntimeType = 'conversational' | 'agentic' | 'coding' | 'research' | 'swarm';

/**
 * Composer vocabulary → runtime vocabulary. `auto` has no runtime (it is the
 * Router path, §6) and maps to `null`, which is what CLEARS a server pin.
 *
 * This mapping is load-bearing: the UI speaks in composer modes (`chat`) while
 * the server validates in runtime names (`conversational`). Sending the composer
 * name straight to the pin endpoint was a real defect — pinning Chat produced a
 * 400, and because the write is fire-and-forget the UI showed a pin that the
 * server had rejected.
 */
export const COMPOSER_MODE_TO_RUNTIME: Record<Exclude<ComposerMode, 'auto'>, RuntimeType> = {
  chat: 'conversational',
  agentic: 'agentic',
  coding: 'coding',
  research: 'research',
  swarm: 'swarm',
};

/** Runtime name → composer mode (the reverse direction, for hydrating the UI). */
export const RUNTIME_TO_COMPOSER_MODE: Record<RuntimeType, ComposerMode> = {
  conversational: 'chat',
  agentic: 'agentic',
  coding: 'coding',
  research: 'research',
  swarm: 'swarm',
};

/** Translate a composer mode to the runtime the server stores; null clears a pin. */
export function composerModeToRuntime(mode: ComposerMode): RuntimeType | null {
  return mode === 'auto' ? null : COMPOSER_MODE_TO_RUNTIME[mode];
}

/** Translate a stored runtime name back to the mode the selector renders. */
export function runtimeToComposerMode(runtime: string | null | undefined): ComposerMode {
  if (!runtime) return 'auto';
  return RUNTIME_TO_COMPOSER_MODE[runtime as RuntimeType] ?? 'auto';
}

export type rightPanelView = 'roster' | 'repo' | 'jobs' | 'telemetry' | 'browser';

export interface Role {
  id: string;
  name: string;
  color: string; // oklch expression or hex
  permissions: string[];
}
