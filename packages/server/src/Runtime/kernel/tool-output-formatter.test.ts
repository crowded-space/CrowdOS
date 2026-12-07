import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MAX_TOOL_OUTPUT_CHARS,
  sanitizeStoreSegment,
  formatToolOutputWithSpillover,
  clampToolOutputSync,
} from './tool-output-formatter.js';
import { setLocalStoreDirForTests, localStoreDirsForTests } from '../../shared/core/local-file.js';

describe('tool-output-formatter', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-spillover-test-'));
    setLocalStoreDirForTests(tempRoot);
  });

  afterEach(async () => {
    setLocalStoreDirForTests(null);
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('returns <= 8000 char outputs unchanged with zero disk writes', async () => {
    const output = 'A'.repeat(MAX_TOOL_OUTPUT_CHARS);
    const res = await formatToolOutputWithSpillover({
      output,
      workspaceId: 'ws-1',
      runId: 'run-1',
      callId: 'call-1',
    });

    expect(res.truncated).toBe(false);
    expect(res.content).toBe(output);
    expect(res.spilloverRelPath).toBeUndefined();

    const { crowdos } = localStoreDirsForTests('ws-1');
    await expect(fs.stat(path.join(crowdos, 'tool-outputs'))).rejects.toThrow();
  });

  it('spills > 8000 chars strictly inside workspace .crowdos/tool-outputs/ and neutralizes traversal & Windows reserved names', async () => {
    const head = 'HEAD_MARKER_' + 'H'.repeat(5000);
    const tail = 'T'.repeat(5000) + '_TAIL_MARKER';
    const output = head + 'M'.repeat(10000) + tail; // 20,000+ chars

    const res = await formatToolOutputWithSpillover({
      output,
      workspaceId: 'ws-sec',
      runId: '../../evil',
      callId: 'CON/../../pwn',
    });

    expect(res.truncated).toBe(true);
    expect(res.content.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS);
    expect(res.content).toContain('[... output truncated');
    expect(res.content).toContain('HEAD_MARKER_');
    expect(res.content).toContain('_TAIL_MARKER');
    expect(res.spilloverRelPath).toBeDefined();
    expect(res.spilloverRelPath).toMatch(/^\.crowdos\/tool-outputs\/[^/]+\/[^/]+\.log$/);
    expect(res.content).toContain(res.spilloverRelPath!);
    expect(res.content).not.toContain(tempRoot);

    const { crowdos } = localStoreDirsForTests('ws-sec');
    const relSuffix = res.spilloverRelPath!.replace(/^\.crowdos\//, '');
    const expectedDiskPath = path.join(crowdos, relSuffix);
    const diskContent = await fs.readFile(expectedDiskPath, 'utf8');
    expect(diskContent).toBe(output);
  });

  it('rejects symlink escape and falls back safely to head+tail truncation', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'outside-escape-'));
    try {
      const { crowdos } = localStoreDirsForTests('ws-sym');
      const toolOutputsRoot = path.join(crowdos, 'tool-outputs');
      await fs.mkdir(toolOutputsRoot, { recursive: true });

      const safeRun = sanitizeStoreSegment('run-sym', 'run');
      const symlinkRunDir = path.join(toolOutputsRoot, safeRun);

      let symlinkCreated = false;
      try {
        await fs.symlink(outsideDir, symlinkRunDir, 'junction');
        symlinkCreated = true;
      } catch {
        // Some Windows environments disallow unprivileged symlinks; test target file fallback if needed.
      }

      if (symlinkCreated) {
        const output = 'Z'.repeat(12_000);
        const res = await formatToolOutputWithSpillover({
          output,
          workspaceId: 'ws-sym',
          runId: 'run-sym',
          callId: 'call-sym',
        });

        expect(res.truncated).toBe(true);
        expect(res.content.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS);
        expect(res.content).toContain('[... output truncated');
        expect(res.spilloverRelPath).toBeUndefined();
        const outsideEntries = await fs.readdir(outsideDir);
        expect(outsideEntries).toHaveLength(0);
      }
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('clampToolOutputSync produces <= 8000 char head+tail preview', () => {
    const output = 'BEGIN_' + 'X'.repeat(15_000) + '_END';
    const res = clampToolOutputSync(output);
    expect(res.truncated).toBe(true);
    expect(res.content.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS);
    expect(res.content).toContain('[... output truncated');
    expect(res.content).toContain('BEGIN_');
    expect(res.content).toContain('_END');
  });
});
