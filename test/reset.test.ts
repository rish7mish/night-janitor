import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadQueue, saveQueue } from '../src/agents/scout.js';
import type { QueueEntry } from '../src/agents/scout.js';
import { saveFixerState } from '../src/lib/fixerstate.js';
import type { FixerState } from '../src/lib/fixerstate.js';
import { resetState } from '../src/lib/reset.js';

const q = (key: string, status: QueueEntry['status'], file = 'src/main/java/A.java'): QueueEntry => ({
  key, rule: 'r', file, line: 1, message: 'm', status, recheckBeforeFix: true, ...(status === 'refused' ? { reason: 'why' } : {}),
});

describe('resetState', () => {
  it('requeues non-done entries, keeps verified verdicts, clears the rest and removes plan/checkpoint files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nj-reset-'));
    saveQueue(dir, [q('d', 'done'), q('r', 'refused'), q('a', 'already-resolved'), q('p', 'pending')]);
    const state: FixerState = {
      night: '2026-12-19', costUsd: 2, startedUnits: ['V', 'N'], windowEnd: 'x', infraStreak: 3,
      units: {
        V: { branch: 'b', status: 'verified', prNumber: 1, lastVerdict: 'ok' },
        N: { branch: 'c', status: 'needs-you', reason: 'bad', lastCommit: 'abc', lastVerdict: 'Left as draft' },
      },
    };
    saveFixerState(dir, state);
    for (const f of ['plan.json', 'plan-test.json', 'checkpoint.json', 'checkpoint-test.json', 'tool-journal.jsonl', 'tool-journal-test.jsonl', 'tool-journal.jsonl.lock']) writeFileSync(join(dir, f), '{}');

    expect(resetState(dir)).toEqual({ requeued: 2, unitsCleared: 1 });
    const queue = loadQueue(dir);
    expect(queue.map((e) => [e.key, e.status])).toEqual([['d', 'done'], ['r', 'pending'], ['a', 'pending'], ['p', 'pending']]);
    expect(queue.some((e) => e.reason !== undefined)).toBe(false);
    const saved = JSON.parse(readFileSync(join(dir, 'fixer.json'), 'utf8')) as FixerState;
    expect(saved.units['V']).toMatchObject({ status: 'verified', prNumber: 1 });
    expect(saved.units['N']).toEqual({ branch: 'c', lastCommit: 'abc' });
    expect(saved.startedUnits).toEqual(['V']);
    expect(saved.windowEnd).toBeUndefined();
    expect(saved.infraStreak).toBeUndefined();
    expect(saved.costUsd).toBe(2);
    for (const f of ['plan.json', 'plan-test.json', 'checkpoint.json', 'checkpoint-test.json', 'tool-journal.jsonl', 'tool-journal-test.jsonl', 'tool-journal.jsonl.lock']) expect(existsSync(join(dir, f))).toBe(false);
  });
});
