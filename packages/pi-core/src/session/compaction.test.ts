import { describe, it, expect } from 'vitest';
import type { PiMessage } from '../ai/types.js';
import {
  compactHistory,
  compactHistoryAsync,
  findSafeCompactionCutIndex,
} from './compaction.js';

describe('session compaction tool-pair boundary safety', () => {
  it('cuts backward before the owning assistant(toolCalls) message when targetCut lands inside tool results (back > 0)', () => {
    const messages: PiMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1 '.repeat(100) },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 't1', arguments: {} },
          { id: 'c2', name: 't2', arguments: {} },
        ],
      },
      { role: 'tool', toolCallId: 'c1', name: 't1', content: 'res1 '.repeat(50) },
      { role: 'tool', toolCallId: 'c2', name: 't2', content: 'res2 '.repeat(50) },
      { role: 'assistant', content: 'done' },
    ];

    // nonSystemMessages has 5 items: [u1(0), assistant(1), tool1(2), tool2(3), assistant(4)]
    // keepRecentMessages = 2 -> targetCut = 3 (lands on tool2). Safe cut must walk back to 1 (assistant).
    const cut = findSafeCompactionCutIndex(messages.slice(1), 2);
    expect(cut).toBe(1);

    const res = compactHistory(messages, {
      maxContextTokens: 200,
      reserveTokens: 50,
      keepRecentMessages: 2,
    });
    expect(res.compacted).toBe(true);
    // Marker replaces u1 only; assistant + both tool results + final assistant stay intact
    expect(res.messages[0].role).toBe('system');
    expect(res.messages[1].content).toContain('[truncated 1 turns]');
    expect(res.messages[2].role).toBe('assistant');
    expect(res.messages[2].toolCalls?.length).toBe(2);
    expect(res.messages[3].role).toBe('tool');
    expect(res.messages[4].role).toBe('tool');
    expect(res.messages[5].role).toBe('assistant');
  });

  it('walks forward past tool turns when group starts at index 0 (back === 0) and never emits [truncated 0 turns]', async () => {
    const messages: PiMessage[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 't1', arguments: {} }],
      },
      { role: 'tool', toolCallId: 'c1', name: 't1', content: 'r1 '.repeat(100) },
      { role: 'tool', toolCallId: 'c2', name: 't2', content: 'r2 '.repeat(100) },
      { role: 'user', content: 'follow up' },
    ];

    // keepRecentMessages = 2 -> targetCut = 2 (lands on tool2), assistant is at 0.
    // Walking back hits 0, so it walks forward past tool2 to index 3.
    const cut = findSafeCompactionCutIndex(messages, 2);
    expect(cut).toBe(3);

    const res = compactHistory(messages, {
      maxContextTokens: 100,
      reserveTokens: 20,
      keepRecentMessages: 2,
    });
    expect(res.compacted).toBe(true);
    expect(res.messages[0].content).toContain('[truncated 3 turns]');
    expect(res.messages[1]).toEqual({ role: 'user', content: 'follow up' });

    // If all non-system messages are one assistant+tool group, forward walk reaches length -> compacted: false
    const allToolGroup: PiMessage[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 't1', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', name: 't1', content: 'r1 '.repeat(100) },
      { role: 'tool', toolCallId: 'c2', name: 't2', content: 'r2 '.repeat(100) },
    ];
    const noCompactSync = compactHistory(allToolGroup, {
      maxContextTokens: 50,
      reserveTokens: 10,
      keepRecentMessages: 1,
    });
    expect(noCompactSync.compacted).toBe(false);
    expect(noCompactSync.messages).toHaveLength(3);

    const noCompactAsync = await compactHistoryAsync(allToolGroup, {
      maxContextTokens: 50,
      reserveTokens: 10,
      keepRecentMessages: 1,
    });
    expect(noCompactAsync.compacted).toBe(false);
    expect(noCompactAsync.droppedCount).toBe(0);
  });
});
