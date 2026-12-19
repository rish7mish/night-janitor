import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { nightKey, saveFixerState } from '../src/lib/fixerstate.js';
import { createRunLog } from '../src/lib/runlog.js';
import { loadPlan, planUnits, remainingPlan, savePlan } from '../src/plan.js';
import type { QueueEntry } from '../src/agents/scout.js';
import { buildUnitsWorkflow, runUnits } from '../src/workflow.js';
import type { UnitsDeps } from '../src/workflow.js';

const A = 'src/main/java/A.java';
const B = 'src/main/java/B.java';
const entry = (key: string, file: string, status: QueueEntry['status']): QueueEntry => ({
  key, rule: 'r', file, line: 1, message: 'm', status, recheckBeforeFix: true,
});

function setup(failFirstFixOn?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'nj-wf-'));
  const config = { ...loadConfig({}), stateDir: join(dir, 'state'), runsDir: join(dir, 'runs'), stopFile: join(dir, 'STOP') };
  const calls: string[] = [];
  let failed = false;
  const runLog = createRunLog(config.runsDir, 'r', () => new Date(), 'fix');
  const deps: UnitsDeps = {
    config,
    runLog,
    async fixUnit(file) {
      calls.push(`fix:${file}`);
      if (file === failFirstFixOn && !failed) {
        failed = true;
        throw new Error('simulated crash');
      }
      return { done: 1 };
    },
    async verifyUnit(file) {
      calls.push(`verify:${file}`);
      return { status: 'verified' };
    },
  };
  savePlan(config.stateDir, planUnits([entry('a', A, 'pending'), entry('b', B, 'pending')], {}));
  const events = () => readFileSync(runLog.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; detail: Record<string, unknown> });
  return { deps, calls, config, events, ckpt: join(config.stateDir, 'checkpoint.json') };
}

describe('plan', () => {
  it('plans files with pending or unsettled done issues, sorted, one unit per file', () => {
    const q = [entry('1', B, 'pending'), entry('2', A, 'done'), entry('3', A, 'pending'), entry('4', 'src/main/java/C.java', 'refused')];
    expect(planUnits(q, {}).units.map((u) => u.file)).toEqual([A, B]);
    expect(planUnits(q, { [A]: { branch: 'x', status: 'verified' } }).units.map((u) => u.file)).toEqual([A, B]);
    const doneOnly = [entry('2', A, 'done')];
    expect(planUnits(doneOnly, { [A]: { branch: 'x', status: 'verified' } }).units).toEqual([]);
    expect(planUnits(doneOnly, { [A]: { branch: 'x', status: 'needs-you' } }).units).toEqual([]);
  });

  it('remainingPlan drops verified, needs-you and no-commits units', () => {
    const plan = planUnits([entry('a', A, 'pending'), entry('b', B, 'pending')], {});
    const units = { [A]: { branch: 'x', status: 'no-commits' as const } };
    expect(remainingPlan(plan, units).units.map((u) => u.file)).toEqual([B]);
  });

  it('builds one fix and one verify step per unit', () => {
    const wf = buildUnitsWorkflow(planUnits([entry('a', A, 'pending'), entry('b', B, 'pending')], {}));
    const ids = wf.nodes.map((n: { id: string }) => n.id);
    expect(ids).toEqual(['input', 'fix_A', 'verify_A', 'fix_B', 'verify_B', 'reporter', 'final']);
  });
});

describe('units workflow on real Omega', () => {
  it('runs fix then verify per unit in order and logs Omega checkpoints', async () => {
    const s = setup();
    expect(await runUnits(s.deps)).toBe('succeeded');
    expect(s.calls).toEqual([`fix:${A}`, `verify:${A}`, `fix:${B}`, `verify:${B}`]);
    expect(existsSync(s.ckpt)).toBe(false);
    expect(s.events().filter((e) => e.event === 'omega_checkpoint').length).toBeGreaterThan(2);
  });

  it('resumes at the interrupted unit through Omega, without redoing finished units', async () => {
    const s = setup(B);
    expect(await runUnits(s.deps)).not.toBe('succeeded');
    expect(existsSync(s.ckpt)).toBe(true);
    s.calls.length = 0;
    expect(await runUnits(s.deps)).toBe('succeeded');
    expect(s.calls).toEqual([`fix:${B}`, `verify:${B}`]);
    const resume = s.events().find((e) => e.event === 'omega_resume');
    expect(String(resume?.detail['message'])).toMatch(/^RESUME from superstep=\d+$/);
    expect(existsSync(s.ckpt)).toBe(false);
  });

  it('falls back to a fresh graph of unsettled units when Omega refuses to resume', async () => {
    const s = setup(B);
    await runUnits(s.deps);
    const saved = JSON.parse(readFileSync(s.ckpt, 'utf8')) as { checkpoint: { graphFingerprint?: string } };
    saved.checkpoint.graphFingerprint = 'tampered';
    writeFileSync(s.ckpt, JSON.stringify(saved));
    saveFixerState(s.config.stateDir, {
      night: nightKey(new Date()), costUsd: 0, startedUnits: [], units: { [A]: { branch: 'x', status: 'verified' } },
    });
    s.calls.length = 0;
    expect(await runUnits(s.deps)).toBe('succeeded');
    const refused = s.events().find((e) => e.event === 'omega_resume_refused');
    expect(String(refused?.detail['reason']).length).toBeGreaterThan(0);
    expect(s.calls).toEqual([`fix:${B}`, `verify:${B}`]);
    expect(loadPlan(s.config.stateDir)?.units.map((u) => u.file)).toEqual([B]);
  });

  it('an empty plan succeeds without running anything', async () => {
    const s = setup();
    savePlan(s.config.stateDir, { units: [] });
    expect(await runUnits(s.deps)).toBe('succeeded');
    expect(s.calls).toEqual([]);
  });
});
