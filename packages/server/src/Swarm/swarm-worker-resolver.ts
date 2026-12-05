// §22/§31: tier-first L3 worker resolution; never invent workers, always disclose substitutions.

import type { AgentProfile } from "../Agents/agent-gate.js";
import { agentGate } from "../Agents/agent-gate.js";

export interface ResolvedWorker {
  agent: AgentProfile;
  /** How the assignee was matched — rides the swarm report. */
  matchKind: "id" | "name" | "level" | "any-l3" | "requesting-agent";
  /** Set when the requested assignee was NOT used. Never silently dropped. */
  honestSubstitution?: string;
}

/** §31: the tier a swarm fans out to. */
export const WORKER_AUTHORITY_LEVEL = 3;

const LEVEL_RE = /^\s*l(?:evel)?[\s_-]?([0-3])\s*$/i;

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

/** Fall back to an available L3 when the plan named a non-worker agent (§31). */
function substituteForNonWorker(
  requested: string,
  named: AgentProfile,
  eligible: readonly AgentProfile[],
): ResolvedWorker | null {
  if (eligible.length === 0) return null;
  // Spread load: random among eligible, never eligible[0] (thundering herd).
  const picked = eligible[Math.floor(Math.random() * eligible.length)];
  return {
    agent: picked,
    matchKind: "any-l3",
    honestSubstitution: `plan assigned "${requested}" to ${named.name} (L${named.authorityLevel}, not the worker tier) — used L3 worker ${picked.name} (${picked.id})`,
  };
}

/**
 * Pick the worker for one task.
 *
 * `candidates` is the already-loaded roster; callers pass it in so an N-task
 * plan resolves against ONE roster read instead of N.
 */
export function resolveWorker(
  assigneeTemplate: string | undefined | null,
  candidates: readonly AgentProfile[],
  opts: { requestingAgent: AgentProfile; excludeIds?: ReadonlySet<string> },
): ResolvedWorker {
  // Default-exclude the requester so a self-assigned plan cannot pile tasks onto the orchestrator.
  const exclude = opts.excludeIds ?? new Set<string>([opts.requestingAgent.id]);
  const requested = typeof assigneeTemplate === "string" ? assigneeTemplate.trim() : "";

  const eligible = candidates.filter(
    (a) => !exclude.has(a.id) && a.authorityLevel === WORKER_AUTHORITY_LEVEL,
  );

  if (requested) {
    const explicit = opts.excludeIds;
    const usable = (a: AgentProfile): boolean => (explicit ? !explicit.has(a.id) : a.id !== opts.requestingAgent.id);
    // Lookup ignores the DEFAULT exclusion so naming the orchestrator still
    // yields the accurate "not the worker tier" substitution; only USING a
    // match as a worker respects it (the requester never runs its own swarm).
    const byId = candidates.find((a) => a.id === requested && !(explicit?.has(a.id) ?? false));
    if (byId) {
      if (byId.authorityLevel === WORKER_AUTHORITY_LEVEL) {
        if (usable(byId)) return { agent: byId, matchKind: "id" };
      } else {
        const sub = substituteForNonWorker(requested, byId, eligible);
        if (sub) return sub;
      }
    }

    const wanted = normalize(requested);
    const byName = candidates.find((a) => normalize(a.name) === wanted && !(explicit?.has(a.id) ?? false));
    if (byName) {
      if (byName.authorityLevel === WORKER_AUTHORITY_LEVEL) {
        if (usable(byName)) return { agent: byName, matchKind: "name" };
      } else {
        const sub = substituteForNonWorker(requested, byName, eligible);
        if (sub) return sub;
      }
    }

    const levelMatch = requested.match(LEVEL_RE);
    if (levelMatch) {
      const level = Number(levelMatch[1]);
      const atLevel = candidates.filter((a) => a.authorityLevel === level && !exclude.has(a.id));
      if (atLevel.length > 0) {
        const picked = atLevel[Math.floor(Math.random() * atLevel.length)];
        if (level === WORKER_AUTHORITY_LEVEL) return { agent: picked, matchKind: "level" };
        return {
          agent: picked,
          matchKind: "level",
          honestSubstitution: `requested ${requested}, but L${level} is not the worker tier — used ${picked.name} (${picked.id})`,
        };
      }
    }
  }

  // The planner named something unusable (or nothing). Fan out to a real L3
  // worker rather than re-running the orchestrator.
  if (eligible.length > 0) {
    const picked = eligible[Math.floor(Math.random() * eligible.length)];
    // A default-excluded requester reads as "excluded", not "unknown" — say so.
    const namedRequester =
      requested !== "" &&
      (normalize(requested) === normalize(opts.requestingAgent.id) ||
        normalize(requested) === normalize(opts.requestingAgent.name));
    return {
      agent: picked,
      matchKind: "any-l3",
      honestSubstitution: namedRequester
        ? `plan assigned the requesting agent ${opts.requestingAgent.name} (${opts.requestingAgent.id}) — used L3 worker ${picked.name} (${picked.id})`
        : requested
          ? `assignee "${requested}" is not a known agent — used L3 worker ${picked.name} (${picked.id})`
          : `no assignee in plan — used L3 worker ${picked.name} (${picked.id})`,
    };
  }

  // Single-tier fallback: use requester only when it is itself an L3.
  if (opts.requestingAgent.authorityLevel === WORKER_AUTHORITY_LEVEL && (opts.excludeIds ? !opts.excludeIds.has(opts.requestingAgent.id) : true)) {
    return {
      agent: opts.requestingAgent,
      matchKind: "requesting-agent",
      honestSubstitution: "no separate L3 worker configured — ran as the requesting L3 agent",
    };
  }

  throw new WorkerUnavailableError(
    requested
      ? `no eligible worker for assignee "${requested}": no L3 agent exists in this workspace`
      : "no eligible worker: no L3 agent exists in this workspace",
  );
}

/** Raised when a task cannot be assigned to any real worker. Never swallowed. */
export class WorkerUnavailableError extends Error {
  readonly code = "worker_unavailable" as const;
  constructor(message: string) {
    super(message);
    this.name = "WorkerUnavailableError";
  }
}

/**
 * Load the roster a swarm resolves against. Workspace-scoped (§30) so a
 * worker can never be pulled from another workspace's roster.
 */
export async function loadWorkerCandidates(workspaceId: string | null | undefined): Promise<AgentProfile[]> {
  // Rethrow DB outages rather than misreporting them as "no L3 agent exists".
  const roster = await agentGate.list({ isTemplate: false, workspaceId: workspaceId ?? undefined });
  return roster.filter((a) => a.status !== "offline" && a.status !== "paused");
}
