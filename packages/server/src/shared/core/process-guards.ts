// Process-level crash guards (§28): log loudly and count detached rejections/exceptions without exiting.
// Request paths, runtimes, and queue jobs retain their own error handling.

import { logMetric } from "./structured-log.js";
import { redactLogPayload } from "./redact.js";

/** Identifies which process installed the guards (server / worker / desktop). */
export type ProcessGuardRole = "server" | "worker" | "desktop";

export interface ProcessGuardOptions {
  role: ProcessGuardRole;
  /** Called after a rejection is logged. Defaults to no-op (log-and-continue). */
  onUnhandledRejection?: (reason: unknown) => void;
}

let installed = false;
let rejectionCount = 0;

function describe(reason: unknown): { message: string; stack?: string } {
  if (reason instanceof Error) {
    return { message: reason.message, stack: reason.stack };
  }
  if (typeof reason === "string") return { message: reason };
  try {
    return { message: JSON.stringify(reason) };
  } catch {
    return { message: String(reason) };
  }
}

/**
 * Install process-level guards. Idempotent — calling twice is a no-op, so a
 * boot path that both imports and calls it cannot double-register listeners.
 */
export function installProcessGuards(options: ProcessGuardOptions): void {
  if (installed) return;
  installed = true;

  process.on("unhandledRejection", (reason: unknown) => {
    rejectionCount += 1;
    const { message, stack } = describe(reason);
    logMetric({
      stage: "process.unhandled_rejection",
      role: options.role,
      count: rejectionCount,
      error: redactLogPayload({ message, stack: stack?.split("\n").slice(0, 4).join("\n") }),
    });
    console.error(
      `[process-guards] Unhandled promise rejection #${rejectionCount} (${options.role}): ${message}`,
    );
    try {
      options.onUnhandledRejection?.(reason);
    } catch (handlerErr) {
      // A broken observer must not turn a logged rejection into a crash.
      console.error("[process-guards] onUnhandledRejection hook threw:", handlerErr);
    }
  });

  // Record uncaught exceptions and keep serving rather than crashing the desktop process.
  process.on("uncaughtException", (err: Error) => {
    logMetric({
      stage: "process.uncaught_exception",
      role: options.role,
      error: redactLogPayload({
        message: err?.message,
        name: err?.name,
        stack: err?.stack?.split("\n").slice(0, 4).join("\n"),
      }),
    });
    console.error(`[process-guards] Uncaught exception (${options.role}):`, err);
  });
}

/** Test seam: reset install state and counters. */
export function resetProcessGuardsForTests(): void {
  installed = false;
  rejectionCount = 0;
}

/** Test seam: number of rejections observed by this process. */
export function processGuardRejectionCount(): number {
  return rejectionCount;
}
