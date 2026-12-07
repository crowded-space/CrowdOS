import type { AgentProfile } from '../Agents/agent-gate.js'
import type { InterpreterOutput, RuntimeType } from './types.js'
import { logMetric } from '../shared/core/structured-log.js'

/** §25 Router inputs (`preferredRuntime` is the channel pin, treated as a preference). */
export interface RoutingContext {
  agent: AgentProfile
  channelName?: string
  /** §6 channel pin, resolved by the caller from channel_settings. */
  preferredRuntime?: RuntimeType
  explicitRuntime?: RuntimeType
  librarianAgentId?: string
  /** §24 stabilized intent — the Router's primary Auto input. */
  interpreterOutput?: InterpreterOutput
}

/** Why a runtime was chosen. Rides the decision log; never invented. */
export type RouteReason =
  | 'explicit'
  | 'pin'
  | 'librarian'
  | 'intent'
  | 'tier'
  | 'rollback'

export interface RouteDecision {
  runtime: RuntimeType
  reason: RouteReason
  /** Runtime that would have been chosen had the rollback flag been on. */
  rolledBackFrom?: RuntimeType
}

/** §31/§25 authority-aware routing table: L0–L1 reasoning, L2 swarm, L3 narrow execution. */
const TIER_ALLOWED: ReadonlyArray<ReadonlySet<RuntimeType>> = [
  // L0 — personal assistant, whole-workspace reasoning.
  new Set<RuntimeType>(['research', 'agentic', 'conversational', 'coding']),
  // L1 — specialist / reasoning tier.
  new Set<RuntimeType>(['research', 'agentic', 'conversational', 'coding']),
  // L2 — sub-specialist / swarm orchestrator (§22, §31).
  new Set<RuntimeType>(['swarm', 'agentic', 'research', 'coding', 'conversational']),
  // L3 — stateless worker: narrow execution, never the swarm engine itself.
  new Set<RuntimeType>(['agentic', 'conversational', 'coding']),
]

/** The runtime a tier falls back to when the intent names nothing usable. */
const TIER_DEFAULT: readonly RuntimeType[] = [
  'agentic', // L0
  'agentic', // L1
  'swarm',   // L2 — orchestration is this tier's job
  'agentic', // L3
]

/** §24 interaction modes map onto runtimes; 'auto' means "no opinion". */
const INTENT_TO_RUNTIME: Record<string, RuntimeType> = {
  chat: 'conversational',
  agentic: 'agentic',
  coding: 'coding',
  research: 'research',
}

export class RuntimeRouter {
  private isResearchV1Enabled(): boolean {
    return String(process.env.RESEARCH_V1 ?? "false").trim().toLowerCase() === "true"
  }

  private isSwarmV1Enabled(): boolean {
    return String(process.env.SWARM_V1 ?? "false").trim().toLowerCase() === "true"
  }

  /** §23/§25 rollback: an off flag pins its runtime to agentic. */
  private applyRollback(runtime: RuntimeType): { runtime: RuntimeType; rolledBackFrom?: RuntimeType } {
    if (runtime === "research" && !this.isResearchV1Enabled()) return { runtime: "agentic", rolledBackFrom: "research" }
    if (runtime === "swarm" && !this.isSwarmV1Enabled()) return { runtime: "agentic", rolledBackFrom: "swarm" }
    return { runtime }
  }

  /** Resolve runtime in precedence order: explicit -> librarian -> channel pin -> intent -> tier default. */
  decide(ctx: RoutingContext): RouteDecision {
    const explicit = ctx.explicitRuntime
    if (explicit) {
      const rolled = this.applyRollback(explicit)
      return rolled.rolledBackFrom
        ? { runtime: rolled.runtime, reason: 'rollback', rolledBackFrom: rolled.rolledBackFrom }
        : { runtime: rolled.runtime, reason: 'explicit' }
    }

    if (ctx.librarianAgentId && ctx.agent.id === ctx.librarianAgentId) {
      const rolled = this.applyRollback('research')
      return rolled.rolledBackFrom
        ? { runtime: rolled.runtime, reason: 'rollback', rolledBackFrom: rolled.rolledBackFrom }
        : { runtime: rolled.runtime, reason: 'librarian' }
    }

    const level = ctx.agent.authorityLevel ?? 0
    const allowed = TIER_ALLOWED[level] ?? TIER_ALLOWED[TIER_ALLOWED.length - 1]

    // §6 pin: honored when the tier permits it and the flag is on. A pin the
    // tier forbids falls through to intent/tier rather than being obeyed.
    if (ctx.preferredRuntime) {
      const pinned = ctx.preferredRuntime
      if (allowed.has(pinned)) {
        const rolled = this.applyRollback(pinned)
        return rolled.rolledBackFrom
          ? { runtime: rolled.runtime, reason: 'rollback', rolledBackFrom: rolled.rolledBackFrom }
          : { runtime: rolled.runtime, reason: 'pin' }
      }
    }

    // §24 → §25: the Interpreter's stabilized mode is the primary Auto input.
    const mode = ctx.interpreterOutput?.mode
    const intended = mode && mode !== 'auto' ? INTENT_TO_RUNTIME[mode] : undefined
    if (intended && allowed.has(intended)) {
      const rolled = this.applyRollback(intended)
      return rolled.rolledBackFrom
        ? { runtime: rolled.runtime, reason: 'rollback', rolledBackFrom: rolled.rolledBackFrom }
        : { runtime: rolled.runtime, reason: 'intent' }
    }

    const fallback = TIER_DEFAULT[level] ?? 'agentic'
    const usable = allowed.has(fallback) ? fallback : 'agentic'
    const rolled = this.applyRollback(usable)
    return rolled.rolledBackFrom
      ? { runtime: rolled.runtime, reason: 'rollback', rolledBackFrom: rolled.rolledBackFrom }
      : { runtime: rolled.runtime, reason: 'tier' }
  }

  decideAndLog(ctx: RoutingContext): RouteDecision {
    const decision = this.decide(ctx)
    // Decision telemetry: one structured line per routing decision so "why did
    // this go to Swarm?" is answerable from the log without a debugger.
    logMetric({
      stage: 'router.decision',
      runtime: decision.runtime,
      reason: decision.reason,
      rolledBackFrom: decision.rolledBackFrom,
      agent: ctx.agent?.name,
      authorityLevel: ctx.agent?.authorityLevel,
      intent: ctx.interpreterOutput?.mode,
    })
    return decision
  }

  route(ctx: RoutingContext): RuntimeType {
    return this.decideAndLog(ctx).runtime
  }
}
