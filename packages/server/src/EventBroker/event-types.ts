import type { ChannelMessage, StructuredToolCall } from "../Messages/message-gate.js";
import type { RuntimeStatus } from "../types/runtime.types.js";
import type { RunStatus } from "../Runs/runs-gate.js";
import {
  isValidMode,
  type Mode,
  type ComposerModePayload,
  type ToolOutputDeltaEventPayload,
} from "@crowdspace/shared";

export { isValidMode };
export type { Mode, ComposerModePayload, ToolOutputDeltaEventPayload };

export interface AgentStatusEventPayload {
  agentId: string;
  status: RuntimeStatus;
}

export interface MessageStreamEventPayload {
  channelId: string;
  agentId: string;
  chunk: string;
  isThoughts?: boolean;
  streamed?: boolean;
  /** Stable per-turn correlation id matching the finalized message:new row. */
  streamTurnId?: string;
}

export interface AgentThinkingEventPayload {
  agentId: string;
  channelId: string;
}

export interface AgentPausedEventPayload {
  agentId: string;
  reason: string;
}

export interface IndexDegradedEventPayload {
  channelId: string;
  path: string;
  reason: string;
}

export interface StrikeInitiatedEventPayload {
  agentId: string;
  strikeCount: number;
  maxStrikes: number;
  reason: string;
  channelId: string;
  timestamp: string;
}

export interface RunStatusChangedEventPayload {
  runId: string;
  agentId: string;
  channelId: string;
  workspaceId?: string | null;
  runtimeType: string;
  status: RunStatus;
  /** RUN-1: previous status (equals `status` only for no-op emissions). */
  from?: RunStatus;
  /** RUN-1: machine-audited writers supply why the transition happened. */
  reason?: string | null;
  errorCode?: string | null;
  rolledBackFrom?: string;
}

export interface BudgetWarningEventPayload {
  profileId: string;
  usage: number;
  cap: number;
}

export interface BudgetExceededEventPayload {
  profileId: string;
  pausedAgents: string[];
}

export interface RunQueuedEventPayload {
  runId: string;
  channelId: string;
  agentId: string;
}

export interface RunCompensationsEventPayload {
  runId: string;
  entries: Array<{
    id: string;
    seq: number;
    toolName: string;
    targetPath: string;
    inverseOp: { op: string; path: string; priorHash?: string; priorContentRef?: string };
    createdAt: string;
  }>;
}

export interface ScheduledTriggeredEventPayload {
  id: string;
  channelId: string;
  task: string;
  cron?: string | null;
  triggeredAt: string;
}

export interface ApprovalRequestedEventPayload {
  runId: string;
  approvalId: string;
  tool: string;
  argsPreview: Record<string, unknown> | null;
  riskClass: string;
  scope?: string | null;
  requestedBy?: string;
  expiresAt?: string;
  channelId?: string;
  workspaceId?: string | null;
  autoApproved?: boolean;
}

export interface ApprovalDecidedEventPayload {
  runId: string;
  approvalId: string;
  tool: string;
  decision: "approved" | "denied" | "expired";
  decidedBy?: string | null;
  scope?: string | null;
  riskClass?: string;
  channelId?: string;
  autoApproved?: boolean;
}

export interface DelegationStartEventPayload {
  parentRunId: string;
  childRunId: string;
  depth: number;
  taskId?: string | null;
}

export interface DelegationCompletedEventPayload {
  parentRunId: string;
  childRunId: string;
  summary: string;
  artifactRef?: string | null;
}

export interface UserMessageEventPayload {
  channelId: string;
  content: string;
  mentions: string[];
  mode?: Mode;
  runtimeMode?: Mode;
  /**
   * Advisory operator display fields (client profile). authorId is NEVER
   * trusted — the socket path derives it from the verified identity (SEC-2).
   * userPreference null/empty means inject nothing into agent context.
   */
  authorName?: string;
  authorTag?: string;
  userPreference?: string | null;
}

export interface BrokerEventMap {
  "agent:status": AgentStatusEventPayload;
  "message:new": ChannelMessage & { metadata?: Record<string, unknown>; toolCalls?: StructuredToolCall[]; streamTurnId?: string };
  "message:stream": MessageStreamEventPayload;
  "agent:thinking": AgentThinkingEventPayload;
  "agent:paused": AgentPausedEventPayload;
  "agent:resumed": { agentId: string };
  "strike:initiated": StrikeInitiatedEventPayload;
  "runtime:snapshot": any;
  "sandbox:updated": { sandboxId: string; workspaceId: string; path: string; changeType: string; timestamp: string };
  "swarm:created": any;
  "swarm:updated": any;
  "swarm:terminated": any;
  "escalation:created": any;
  "budget:warning": BudgetWarningEventPayload;
  "budget:exceeded": BudgetExceededEventPayload;
  "workspace:sync": Record<string, never>;
  "tool:start": { callId?: string; agentId: string; channelId: string; toolName: string; input: any; runId?: string | null };
  "tool:output_delta": ToolOutputDeltaEventPayload;
  "tool:complete": { callId?: string; agentId: string; channelId: string; toolName: string; output?: string; error?: string; success: boolean; durationMs?: number; structuredToolCall?: StructuredToolCall; runId?: string | null };
  "run.status_changed": RunStatusChangedEventPayload;
  "run.queued": RunQueuedEventPayload;
  "run.compensations": RunCompensationsEventPayload;
  "index:degraded": IndexDegradedEventPayload;
  "scheduled:triggered": ScheduledTriggeredEventPayload;
  "approval.requested": ApprovalRequestedEventPayload;
  "approval.decided": ApprovalDecidedEventPayload;
  "delegation:start": DelegationStartEventPayload;
  "delegation:completed": DelegationCompletedEventPayload;
  "artifact.created": { runId: string | null; artifactId: string; artifactType?: string; channelId?: string; workspaceId?: string };
  "diff.created": { runId: string | null; artifactId: string; artifactType?: string; channelId?: string; workspaceId?: string };
  "artifact.updated": { runId: string | null; artifactId: string; artifactType?: string; channelId?: string; workspaceId?: string };
  "channel:mount-updated": any;
  "category:mount-updated": any;
  "workspace:mount-updated": any;
}

export type BrokerEventType = keyof BrokerEventMap;

export interface BrokerEvent<TType extends BrokerEventType = BrokerEventType> {
  eventId: string;
  seq?: number | null;
  type: TType;
  channelId?: string;
  payload: BrokerEventMap[TType];
  timestamp: Date;
}

/**
 * Wire format for socket emission (EVT-0): correlation fields live at the top
 * level alongside the original payload so consumers reading `event.payload`
 * keep working. Live events carry seq=null until persisted; replayed durable
 * rows always carry their allocated seq.
 */
export interface EventEnvelope<TType extends BrokerEventType = BrokerEventType> {
  eventId: string;
  seq?: number | null;
  timestamp: Date;
  type: TType;
  payload: BrokerEventMap[TType];
}

export type SocketServerToClientEvents = {
  [TType in BrokerEventType]: (payload: BrokerEventMap[TType]) => void;
} & {
  // B3 live view: socket-direct, never broker contract events. Declared inline
  // so the broker domain does not depend on Browser types.
  "browser:frame": (frame: {
    workspaceId: string;
    mimeType: "image/jpeg";
    data: string;
    ts: number;
  }) => void;
  "browser:state": (state: {
    workspaceId: string;
    open: boolean;
    url: string | null;
    title: string | null;
  }) => void;
};

export interface SocketClientToServerEvents {
  "user:message": (payload: UserMessageEventPayload) => void;
  /** Cancel in-flight runs for a channel (optionally a specific agent, or exactly one run by id). */
  "user:cancel": (payload: { channelId: string; agentId?: string; runId?: string }) => void;
  "run:resume": (payload: { runId: string }) => void;
  "run:compensations:list": (payload: { runId: string }) => void;
  "run:compensation:undo": (payload: { runId: string; compId: string }) => void;
  "approval:decide": (payload: { approvalId: string; decision: "approved" | "denied"; scope?: string | null }) => void;
  "approval:list": (payload: { runId: string }) => void;
  "browser:subscribe": (payload: { workspaceId?: string }) => void;
  "browser:unsubscribe": (payload: { workspaceId?: string }) => void;
}
