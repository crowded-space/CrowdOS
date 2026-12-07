import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { filesystemGate } from '../../Filesystem/filesystem-gate.js';
import { resolveLocalStoreDir, writeFileAtomic } from '../../shared/core/local-file.js';

export const MAX_TOOL_OUTPUT_CHARS = 8000;
export const HEAD_CHARS = 3800;
export const TAIL_CHARS = 3800;

const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/**
 * Sanitize a runId/callId into a safe, collision-resistant filename segment.
 * Neutralizes traversal sequences, empty strings, and Windows reserved device names.
 */
export function sanitizeStoreSegment(raw: string, fallback = 'item'): string {
  const source = typeof raw === 'string' ? raw : String(raw ?? '');
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 8);

  let stem = source
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');

  const baseUpper = stem.split('.')[0]?.toUpperCase() ?? '';
  if (!stem || WINDOWS_RESERVED_NAMES.has(baseUpper)) {
    stem = fallback;
  }

  if (stem.length > 48) {
    stem = stem.slice(0, 48).replace(/[._-]+$/g, '') || fallback;
  }

  return `${stem}_${hash}`;
}

function buildHeadTailPreview(
  output: string,
  spilloverRelPath?: string,
): { content: string; truncated: boolean } {
  if (!output || output.length <= MAX_TOOL_OUTPUT_CHARS) {
    return { content: output, truncated: false };
  }

  const makeMarker = (omittedChars: number): string =>
    spilloverRelPath
      ? `\n[... output truncated (${omittedChars} chars omitted; full output saved to ${spilloverRelPath}) ...]\n`
      : `\n[... output truncated (${omittedChars} chars omitted) to fit context budget ...]\n`;

  // Budget head/tail using worst-case digit count so the final string never exceeds MAX_TOOL_OUTPUT_CHARS.
  const worstCaseMarker = makeMarker(output.length);
  const available = Math.max(0, MAX_TOOL_OUTPUT_CHARS - worstCaseMarker.length);
  const headLen = Math.min(HEAD_CHARS, Math.floor(available / 2));
  const tailLen = Math.min(TAIL_CHARS, Math.max(0, available - headLen));

  const omitted = Math.max(0, output.length - headLen - tailLen);
  const marker = makeMarker(omitted);
  const head = output.slice(0, headLen);
  const tail = tailLen > 0 ? output.slice(output.length - tailLen) : '';

  return {
    content: `${head}${marker}${tail}`,
    truncated: true,
  };
}

/**
 * Synchronous head+tail clamp for paths without async spillover (or fallback).
 */
export function clampToolOutputSync(output: string): { content: string; truncated: boolean } {
  return buildHeadTailPreview(output);
}

export interface FormatToolOutputInput {
  output: string;
  workspaceId?: string | null;
  runId?: string | null;
  callId?: string | null;
}

export interface FormatToolOutputResult {
  content: string;
  truncated: boolean;
  spilloverRelPath?: string;
}

/**
 * Format tool output for prompt history:
 * - <= 8000 chars: returns unchanged with zero disk I/O.
 * - > 8000 chars: when runId is present, spills full output to workspace-local
 *   `<localStore>/tool-outputs/<safeRun>/<safeCall>.log` after realpath & symlink checks,
 *   and returns a <= 8000-char head+tail preview with a Zone-A relative pointer.
 */
export async function formatToolOutputWithSpillover(
  input: FormatToolOutputInput,
): Promise<FormatToolOutputResult> {
  const { output, workspaceId, runId, callId } = input;
  if (!output || output.length <= MAX_TOOL_OUTPUT_CHARS) {
    return { content: output, truncated: false };
  }

  let spilloverRelPath: string | undefined;

  if (runId && runId.trim().length > 0) {
    try {
      const storeDir = resolveLocalStoreDir(workspaceId);
      const rootDir = path.join(storeDir, 'tool-outputs');
      await fs.mkdir(rootDir, { recursive: true });
      const rootReal = await fs.realpath(rootDir);

      const safeRun = sanitizeStoreSegment(runId, 'run');
      const safeCall = sanitizeStoreSegment(callId && callId.trim() ? callId : 'call', 'call');
      const runDir = path.join(rootReal, safeRun);

      // Refuse symlinked runDir before creating/resolving
      try {
        const dirStat = await fs.lstat(runDir);
        if (dirStat.isSymbolicLink()) {
          throw new Error('Refusing symlinked spillover run directory');
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }

      await fs.mkdir(runDir, { recursive: true });
      const runDirReal = await fs.realpath(runDir);
      if (!filesystemGate.isInsideRoot(runDirReal, rootReal)) {
        throw new Error('Spillover run directory escaped store root');
      }

      const targetFile = path.join(runDirReal, `${safeCall}.log`);
      try {
        const fileStat = await fs.lstat(targetFile);
        if (fileStat.isSymbolicLink()) {
          throw new Error('Refusing symlinked spillover target file');
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }

      await writeFileAtomic(targetFile, output);
      spilloverRelPath = `.crowdos/tool-outputs/${safeRun}/${safeCall}.log`;
    } catch {
      // Spillover write failure must never crash the turn; fall back to head+tail clamp.
      spilloverRelPath = undefined;
    }
  }

  const preview = buildHeadTailPreview(output, spilloverRelPath);
  return {
    content: preview.content,
    truncated: preview.truncated,
    ...(spilloverRelPath ? { spilloverRelPath } : {}),
  };
}
