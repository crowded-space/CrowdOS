import { createHash } from 'node:crypto';

const WINDOW_SIZE = 10;
const NUDGE_THRESHOLD = 3;
const HALT_THRESHOLD = 4;

const MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'delete_file',
  'create_file',
  'patch_file',
]);

/**
 * Deterministic JSON serialization with sorted object keys.
 * Safely handles cycles, BigInt, and undefined values.
 */
export function canonicalizeArgs(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') {
    return Number.isFinite(value) || typeof value === 'boolean' ? JSON.stringify(value) : 'null';
  }
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value !== 'object') return JSON.stringify(String(value));

  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => (item === undefined ? 'null' : canonicalizeArgs(item, seen)));
      return `[${items.join(',')}]`;
    }

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const v = record[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      parts.push(`${JSON.stringify(k)}:${canonicalizeArgs(v, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Normalize an error message into a stable signature for consecutive-error detection.
 */
export function normalizeErrorSignature(error: string): string {
  return (error || '')
    .trim()
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, '<ts>')
    .replace(/\b[0-9a-f]{8,}\b/g, '<hex>')
    .replace(/\bline\s+\d+\b/g, 'line <n>')
    .replace(/:\d+:\d+\b/g, ':<n>:<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function hashArgs(args: unknown): string {
  return createHash('sha256').update(canonicalizeArgs(args)).digest('hex').slice(0, 16);
}

export type BeforeBatchDecision =
  | { action: 'ok' }
  | { action: 'halt'; reason: string; toolName: string; repeatCount: number };

export type AfterCallDecision =
  | { action: 'ok' }
  | { action: 'nudge'; nudgeText: string }
  | { action: 'halt'; reason: string; toolName: string; repeatCount: number };

export class DoomLoopGuard {
  private window: Array<{ toolName: string; argsHash: string }> = [];
  private consecutiveError: { key: string; toolName: string; count: number } | null = null;
  private nudgedCallKeys = new Set<string>();
  private nudgedErrorKeys = new Set<string>();

  private countInWindow(toolName: string, argsHash: string): number {
    let count = 0;
    for (const entry of this.window) {
      if (entry.toolName === toolName && entry.argsHash === argsHash) {
        count++;
      }
    }
    return count;
  }

  /**
   * Inspect planned tool calls BEFORE dispatching them.
   * Halts if any call would be the 4th duplicate repeat or follows 3+ consecutive identical errors.
   */
  evaluateBeforeBatch(calls: Array<{ toolName: string; args: unknown }>): BeforeBatchDecision {
    const batchCounts = new Map<string, number>();

    for (const call of calls) {
      const argsHash = hashArgs(call.args);
      const callKey = `${call.toolName}:${argsHash}`;
      const priorCount = this.countInWindow(call.toolName, argsHash) + (batchCounts.get(callKey) ?? 0);

      if (priorCount >= NUDGE_THRESHOLD) {
        const repeatCount = priorCount + 1;
        return {
          action: 'halt',
          toolName: call.toolName,
          repeatCount,
          reason: `Doom loop halted before dispatch: "${call.toolName}" repeated ${repeatCount} times with identical arguments.`,
        };
      }

      if (
        this.consecutiveError &&
        this.consecutiveError.toolName === call.toolName &&
        this.consecutiveError.count >= NUDGE_THRESHOLD &&
        this.nudgedErrorKeys.has(this.consecutiveError.key)
      ) {
        const repeatCount = this.consecutiveError.count + 1;
        return {
          action: 'halt',
          toolName: call.toolName,
          repeatCount,
          reason: `Doom loop halted before dispatch: "${call.toolName}" failed ${this.consecutiveError.count} consecutive times with identical error.`,
        };
      }

      batchCounts.set(callKey, (batchCounts.get(callKey) ?? 0) + 1);
    }

    return { action: 'ok' };
  }

  /**
   * Record an executed tool call and decide whether to continue, nudge (3rd repeat), or halt (4th).
   */
  recordAfterCall(
    call: { toolName: string; args: unknown },
    result: { success: boolean; error?: string; output?: string },
  ): AfterCallDecision {
    const argsHash = hashArgs(call.args);
    const callKey = `${call.toolName}:${argsHash}`;
    const alreadyInWindow = this.countInWindow(call.toolName, argsHash) > 0;

    // TDD protection: a novel successful filesystem mutation resets prior read/exec repeat history.
    if (result.success && MUTATION_TOOLS.has(call.toolName) && !alreadyInWindow) {
      this.window = [{ toolName: call.toolName, argsHash }];
      this.consecutiveError = null;
      this.nudgedCallKeys.clear();
      this.nudgedErrorKeys.clear();
      return { action: 'ok' };
    }

    this.window.push({ toolName: call.toolName, argsHash });
    if (this.window.length > WINDOW_SIZE) {
      this.window.shift();
    }

    if (!result.success) {
      const errorSig = normalizeErrorSignature(result.error || result.output || 'unknown tool error');
      const errorKey = `${call.toolName}:${errorSig}`;
      if (this.consecutiveError && this.consecutiveError.key === errorKey) {
        this.consecutiveError.count++;
      } else {
        this.consecutiveError = { key: errorKey, toolName: call.toolName, count: 1 };
      }

      if (this.consecutiveError.count >= HALT_THRESHOLD) {
        return {
          action: 'halt',
          toolName: call.toolName,
          repeatCount: this.consecutiveError.count,
          reason: `Doom loop halted: "${call.toolName}" failed ${this.consecutiveError.count} consecutive times with identical error.`,
        };
      }
    } else {
      this.consecutiveError = null;
    }

    const callCount = this.countInWindow(call.toolName, argsHash);
    if (callCount >= HALT_THRESHOLD) {
      return {
        action: 'halt',
        toolName: call.toolName,
        repeatCount: callCount,
        reason: `Doom loop halted: "${call.toolName}" repeated ${callCount} times with identical arguments.`,
      };
    }

    if (
      this.consecutiveError &&
      this.consecutiveError.count === NUDGE_THRESHOLD &&
      !this.nudgedErrorKeys.has(this.consecutiveError.key)
    ) {
      this.nudgedErrorKeys.add(this.consecutiveError.key);
      return {
        action: 'nudge',
        nudgeText: `\n\n[Loop detected: you have repeated "${call.toolName}" 3 times with identical arguments or identical errors. Change strategy or conclude.]`,
      };
    }

    if (callCount === NUDGE_THRESHOLD && !this.nudgedCallKeys.has(callKey)) {
      this.nudgedCallKeys.add(callKey);
      return {
        action: 'nudge',
        nudgeText: `\n\n[Loop detected: you have repeated "${call.toolName}" 3 times with identical arguments or identical errors. Change strategy or conclude.]`,
      };
    }

    return { action: 'ok' };
  }
}
