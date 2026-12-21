import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadQueue, saveQueue } from '../agents/scout.js';
import type { QueueEntry } from '../agents/scout.js';
import { saveFixerState } from './fixerstate.js';
import type { FixerState } from './fixerstate.js';

export interface ResetResult {
  readonly requeued: number;
  readonly unitsCleared: number;
}

const FILES = ['plan.json', 'plan-test.json', 'plan-reserve.json', 'checkpoint.json', 'checkpoint-test.json', 'checkpoint-reserve.json'];

/**
 * Undo a failed or rehearsal run: every queue entry that is not done goes back to pending, unit verdicts
 * other than "verified" are cleared (commits and branches stay), and plan/checkpoint files are removed.
 */
export function resetState(stateDir: string): ResetResult {
  let requeued = 0;
  const queue: QueueEntry[] = loadQueue(stateDir).map((e) => {
    if (e.status === 'done' || e.status === 'pending') return e;
    requeued++;
    const { reason: _reason, ...rest } = e;
    return { ...rest, status: 'pending' };
  });
  saveQueue(stateDir, queue);

  let unitsCleared = 0;
  const path = join(stateDir, 'fixer.json');
  if (existsSync(path)) {
    const state = JSON.parse(readFileSync(path, 'utf8')) as FixerState;
    const kept = new Set<string>();
    for (const [file, u] of Object.entries(state.units)) {
      if (u.status === 'verified') {
        kept.add(file);
        continue;
      }
      if (u.status !== undefined) unitsCleared++;
      delete u.status;
      delete u.reason;
      delete u.lastVerdict;
      delete u.followUp;
    }
    state.startedUnits = state.startedUnits.filter((f) => kept.has(f));
    delete state.windowEnd;
    delete state.infraStreak;
    saveFixerState(stateDir, state);
  }
  for (const f of FILES) rmSync(join(stateDir, f), { force: true });
  if (existsSync(stateDir)) {
    for (const f of readdirSync(stateDir)) {
      if (f.startsWith('tool-journal')) rmSync(join(stateDir, f), { recursive: true, force: true });
    }
  }
  return { requeued, unitsCleared };
}
