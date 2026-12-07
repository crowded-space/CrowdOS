import { describe, it, expect } from 'vitest';
import {
  canonicalizeArgs,
  normalizeErrorSignature,
  DoomLoopGuard,
} from './doom-loop-guard.js';

describe('doom-loop-guard', () => {
  it('canonicalizeArgs hashes reordered object keys identically and handles cycles/BigInt', () => {
    const a = canonicalizeArgs({ b: 2, a: { d: 4, c: 3 }, arr: [{ y: 1, x: 2 }] });
    const b = canonicalizeArgs({ a: { c: 3, d: 4 }, arr: [{ x: 2, y: 1 }], b: 2 });
    expect(a).toBe(b);

    const cyclic: Record<string, unknown> = { big: 42n };
    cyclic.self = cyclic;
    expect(canonicalizeArgs(cyclic)).toBe('{"big":"42","self":"[Circular]"}');
  });

  it('nudges on 3rd identical call and halts pre-dispatch on 4th repeat', () => {
    const guard = new DoomLoopGuard();
    const callA = { toolName: 'read_file', args: { path: 'foo.ts', offset: 0 } };
    const callB = { toolName: 'read_file', args: { offset: 0, path: 'foo.ts' } }; // reordered keys

    expect(guard.evaluateBeforeBatch([callA]).action).toBe('ok');
    expect(guard.recordAfterCall(callA, { success: true, output: 'ok' }).action).toBe('ok');

    expect(guard.evaluateBeforeBatch([callB]).action).toBe('ok');
    expect(guard.recordAfterCall(callB, { success: true, output: 'ok' }).action).toBe('ok');

    expect(guard.evaluateBeforeBatch([callA]).action).toBe('ok');
    const third = guard.recordAfterCall(callA, { success: true, output: 'ok' });
    expect(third.action).toBe('nudge');
    if (third.action === 'nudge') {
      expect(third.nudgeText).toContain('[Loop detected:');
      expect(third.nudgeText).toContain('read_file');
    }

    const fourthPre = guard.evaluateBeforeBatch([callB]);
    expect(fourthPre.action).toBe('halt');
    if (fourthPre.action === 'halt') {
      expect(fourthPre.toolName).toBe('read_file');
      expect(fourthPre.repeatCount).toBe(4);
    }
  });

  it('nudges on 3rd consecutive identical error (normalized) and halts on 4th', () => {
    const guard = new DoomLoopGuard();
    const sig1 = normalizeErrorSignature('ENOENT at 2026-12-07T10:00:00Z id deadbeef1234 line 12');
    const sig2 = normalizeErrorSignature('ENOENT at 2026-12-07T10:01:00Z id cafebabe9999 line 99');
    expect(sig1).toBe(sig2);

    for (let i = 1; i <= 2; i++) {
      const call = { toolName: 'run_command', args: { cmd: `npm test ${i}` } };
      expect(guard.evaluateBeforeBatch([call]).action).toBe('ok');
      const res = guard.recordAfterCall(call, {
        success: false,
        error: `Command failed at 2026-12-07T10:0${i}:00Z id deadbeef${i}${i}${i}${i}`,
      });
      expect(res.action).toBe('ok');
    }

    const thirdCall = { toolName: 'run_command', args: { cmd: 'npm test 3' } };
    expect(guard.evaluateBeforeBatch([thirdCall]).action).toBe('ok');
    const third = guard.recordAfterCall(thirdCall, {
      success: false,
      error: 'Command failed at 2026-12-07T10:03:00Z id abcdef123456',
    });
    expect(third.action).toBe('nudge');

    const fourthCall = { toolName: 'run_command', args: { cmd: 'npm test 4' } };
    const fourthPre = guard.evaluateBeforeBatch([fourthCall]);
    expect(fourthPre.action).toBe('halt');
  });

  it('does NOT false-trip on a 4-cycle TDD sequence (test -> novel edit -> test -> novel edit ...)', () => {
    const guard = new DoomLoopGuard();
    const testCall = { toolName: 'run_command', args: { cmd: 'npm test' } };

    for (let cycle = 1; cycle <= 4; cycle++) {
      expect(guard.evaluateBeforeBatch([testCall]).action).toBe('ok');
      expect(guard.recordAfterCall(testCall, { success: false, error: `Test ${cycle} failed` }).action).toBe('ok');

      const editCall = {
        toolName: 'edit_file',
        args: { path: 'src/app.ts', targetContent: `v${cycle - 1}`, replacementContent: `v${cycle}` },
      };
      expect(guard.evaluateBeforeBatch([editCall]).action).toBe('ok');
      expect(guard.recordAfterCall(editCall, { success: true, output: 'Edited' }).action).toBe('ok');
    }

    // Final passing test run after 4th edit
    expect(guard.evaluateBeforeBatch([testCall]).action).toBe('ok');
    expect(guard.recordAfterCall(testCall, { success: true, output: 'All tests passed' }).action).toBe('ok');
  });
});
