// Single append-only writer for <userData>/logs/desktop.log; errors are swallowed.

import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { dirname } from "node:path";

let activeStream: { path: string; stream: WriteStream } | null = null;
let installedTee = false;

export function writeDesktopLogLine(logFile: string, line: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      if (activeStream && activeStream.path !== logFile) {
        try {
          activeStream.stream.end();
        } catch {
          // ignore close errors
        }
        activeStream = null;
      }
      if (!activeStream) {
        mkdirSync(dirname(logFile), { recursive: true });
        const stream = createWriteStream(logFile, { flags: "a", encoding: "utf8" });
        stream.on("error", () => {
          if (activeStream?.stream === stream) activeStream = null;
          resolve();
        });
        activeStream = { path: logFile, stream };
      }
      const sanitized = String(line).replace(/[\r\n]+/g, " ").trimEnd() + "\n";
      activeStream.stream.write(sanitized, () => resolve());
    } catch {
      resolve();
    }
  });
}

export function appendDesktopLog(logFile: string, line: string): void {
  void writeDesktopLogLine(logFile, line);
}

/** Close the active log stream (primarily for test cleanup on Windows). */
export function closeDesktopLogStream(): Promise<void> {
  if (!activeStream) return Promise.resolve();
  const current = activeStream.stream;
  activeStream = null;
  return new Promise((resolve) => {
    try {
      current.end(() => resolve());
    } catch {
      resolve();
    }
  });
}

/** Best-effort timestamped line for the shared desktop log. */
export function logDesktopLine(logFile: string, level: string, message: string): void {
  const ts = new Date().toISOString();
  const clean = String(message).replace(/[\r\n]+/g, " ").trimEnd();
  void writeDesktopLogLine(logFile, `${ts} [${level}] ${clean}`);
}

/** Tee main-process console warn/error into the desktop log. */
export function startDesktopLogTee(logFile: string): void {
  if (installedTee) return;
  installedTee = true;
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);
  console.warn = (...args: unknown[]) => {
    try {
      logDesktopLine(logFile, "warn", args.map((a) => (typeof a === "string" ? a : safeStringify(a))).join(" "));
    } catch {}
    origWarn(...args);
  };
  console.error = (...args: unknown[]) => {
    try {
      logDesktopLine(logFile, "error", args.map((a) => (typeof a === "string" ? a : safeStringify(a))).join(" "));
    } catch {}
    origError(...args);
  };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
