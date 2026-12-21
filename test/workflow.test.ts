import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { loadFixerState, nightKey, saveFixerState } from '../src/lib/fixerstate.js';
import { createRunLog } from '../src/lib/runlog.js';
import { PHASE_PREFIX, loadPlan, planUnits, remainingPlan, savePlan } from '../src/plan.js';
import type { Phase } from '../src/plan.js';
import { unitBranch } from '../src/lib/git.js';
import type { QueueEntry } from '../src/agents/scout.js';
import { buildUnitsWorkflow, maxSuperstepsFor, runNight, runUnits } from '../src/workflow.js';
import type { NightDeps, StepOutput, UnitsDeps } from '../src/workflow.js';

const slugOf = (file: string): string => planUnits([entry('x', file, 'pending')], {}).units[0]?.slug ?? '';
const A = 'src/main/java/A.java';
const B = 'src/main/java/B.java';
const T = 'src/test/java/TestT.java';
const entry = (key: string, file: string, status: QueueEntry['status']): QueueEntry => ({
  key, rule: 'r', file, line: 1, message: 'm', status, recheckBeforeFix: true,
});

interface Clock {
  t: Date;
}

function setup(failFirstFixOn?: string, clock?: Clock, onFix?: (file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'nj-wf-'));
  const config = { ...loadConfig({}), stateDir: join(dir, 'state'), runsDir: join(dir, 'runs'), stopFile: join(dir, 'STOP') };
  const calls: string[] = [];
  let failed = false;
  const runLog = createRunLog(config.runsDir, 'r', () => new Date(), 'fix');
  const deps: UnitsDeps = {
    config,
    runLog,
    ...(clock === undefined ? {} : { now: () => clock.t }),
    async fixUnit(file) {
      calls.push(`fix:${file}`);
      onFix?.(file);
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
    expect(ids).toEqual(['input', 'fix_A', 'verify_A', 'fix_B', 'verify_B', 'final']);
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

  it('a resume after a completed fix step does not call the fixer again, and warns about no journal never', async () => {
    const warnings: string[] = [];
    const onWarn = (w: Error & { code?: string }): void => void warnings.push(w.code ?? w.name);
    process.on('warning', onWarn);
    const s = setup();
    let crash = true;
    const deps: UnitsDeps = {
      ...s.deps,
      async verifyUnit(file) {
        s.calls.push(`verify:${file}`);
        if (file === A && crash) {
          crash = false;
          throw new Error('simulated crash after fix');
        }
        return { status: 'verified' };
      },
    };
    expect(await runUnits(deps)).not.toBe('succeeded');
    expect(existsSync(join(s.config.stateDir, 'tool-journal.jsonl'))).toBe(true);
    s.calls.length = 0;
    expect(await runUnits(deps)).toBe('succeeded');
    process.off('warning', onWarn);
    expect(s.calls).not.toContain(`fix:${A}`);
    expect(s.calls).toEqual([`verify:${A}`, `fix:${B}`, `verify:${B}`]);
    expect(existsSync(join(s.config.stateDir, 'tool-journal.jsonl'))).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(warnings).not.toContain('OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT');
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

describe('SonarQube follow-up routed by the graph', () => {
  const again = (round: number): StepOutput => ({ status: 'follow-up', followUp: true, round, issues: 'S125@299' });
  const verified: StepOutput = { status: 'verified' };

  /** verify of A answers from `script` in order; every other call is verified. A fix can be made to throw once. */
  function looping(script: StepOutput[], failFixCall?: number) {
    const s = setup();
    const queue = [...script];
    let fixCalls = 0;
    const deps: UnitsDeps = {
      ...s.deps,
      async fixUnit(file) {
        s.calls.push(`fix:${file}`);
        if (file === A && ++fixCalls === failFixCall) throw new Error('simulated crash in the follow-up fix');
        return { done: 1 };
      },
      async verifyUnit(file) {
        s.calls.push(`verify:${file}`);
        return file === A ? (queue.shift() ?? verified) : verified;
      },
    };
    const journalSteps = (node: string) => {
      const path = join(s.config.stateDir, 'tool-journal.jsonl');
      if (!existsSync(path)) return [];
      const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '');
      const recs = lines.map((l) => JSON.parse(l) as { stepId: string; status: string; metadata?: { workflowNodeId?: string } });
      // The file is append-only: keep each step's latest record.
      const latest = new Map(recs.filter((r) => r.metadata?.workflowNodeId === node).map((r) => [r.stepId, r] as const));
      return [...latest.values()];
    };
    return { s, deps, journalSteps };
  }

  it('one round: verify goes back to fix once, then the next unit follows', async () => {
    const l = looping([again(1)]);
    expect(await runUnits(l.deps)).toBe('succeeded');
    expect(l.s.calls).toEqual([`fix:${A}`, `verify:${A}`, `fix:${A}`, `verify:${A}`, `fix:${B}`, `verify:${B}`]);
    expect(l.s.events().filter((e) => e.event === 'omega_step_started' && e.detail['node'] === `fix_${slugOf(A)}`)).toHaveLength(2);
  });

  it('the second fix execution is journaled under its own key and never replays the first', async () => {
    const l = looping([again(1)]);
    const seen: string[][] = [];
    const first = l.deps.fixUnit;
    // Journal records of fix_A (their statuses) as each execution of it starts.
    l.deps.fixUnit = async (file) => {
      if (file === A) seen.push(l.journalSteps(`fix_${slugOf(A)}`).map((r) => r.status));
      return first(file);
    };
    await runUnits(l.deps);
    expect(l.s.calls.filter((c) => c === `fix:${A}`)).toHaveLength(2); // a replay would have skipped the second call
    // First execution: only its own `started` record. Second: the first's `succeeded` plus a new `started` under another key.
    expect(seen).toEqual([['started'], ['succeeded', 'started']]);
  });

  it('two rounds, then the unit ends as needs-you and the graph moves on', async () => {
    const l = looping([again(1), again(2), { status: 'needs-you', reason: 'round limit' }]);
    expect(await runUnits(l.deps)).toBe('succeeded');
    expect(l.s.calls.filter((c) => c === `fix:${A}`)).toHaveLength(3);
    expect(l.s.calls.filter((c) => c === `verify:${A}`)).toHaveLength(3);
    expect(l.s.calls.slice(-2)).toEqual([`fix:${B}`, `verify:${B}`]);
  });

  it('a round past the limit is not routed (it cannot end the graph early)', async () => {
    const l = looping([again(3)]);
    expect(await runUnits(l.deps)).toBe('succeeded');
    expect(l.s.calls).toEqual([`fix:${A}`, `verify:${A}`, `fix:${B}`, `verify:${B}`]);
  });

  it('a crash during the follow-up fix resumes in that round, without redoing the first fix', async () => {
    const l = looping([again(1)], 2);
    expect(await runUnits(l.deps)).not.toBe('succeeded');
    expect(existsSync(l.s.ckpt)).toBe(true);
    l.s.calls.length = 0;
    expect(await runUnits(l.deps)).toBe('succeeded');
    expect(l.s.calls).toEqual([`fix:${A}`, `verify:${A}`, `fix:${B}`, `verify:${B}`]);
    expect(String(l.s.events().find((e) => e.event === 'omega_resume')?.detail['message'])).toMatch(/^RESUME from superstep=\d+$/);
    expect(l.s.events().map((e) => e.event)).not.toContain('omega_resume_refused');
  });
});

describe('stop leaves untouched units alone', () => {
  const stoppedFix = (s: ReturnType<typeof setup>, startA: boolean): UnitsDeps => ({
    ...s.deps,
    async fixUnit(file) {
      s.calls.push(`fix:${file}`);
      if (startA) {
        saveFixerState(s.config.stateDir, { night: nightKey(new Date()), costUsd: 0, startedUnits: [A], units: {} });
      }
      return { done: 0, stoppedBy: 'stop-file' };
    },
  });

  it('units never started get no fix, no verify, no verdict; only skipped events', async () => {
    const s = setup();
    expect(await runUnits(stoppedFix(s, false))).toBe('succeeded');
    expect(s.calls).toEqual([`fix:${A}`]); // the first call found the stop; nothing else ran
    const skipped = s.events().filter((e) => e.event === 'unit_skipped');
    expect(skipped.map((e) => [e.detail['step'], e.detail['file'], e.detail['reason']])).toEqual([
      ['verify', A, 'stopped'], ['fix', B, 'stopped'], ['verify', B, 'stopped'],
    ]);
    expect(s.events().map((e) => e.event)).not.toContain('window_closed');
  });

  it('a unit that had started is still verified; the rest is skipped', async () => {
    const s = setup();
    await runUnits(stoppedFix(s, true));
    expect(s.calls).toEqual([`fix:${A}`, `verify:${A}`]);
  });
});

describe('patient scout and --phases', () => {
  const evening = () => new Date(2026, 2, 4, 22, 0);

  function flaky(errors: Error[], phases?: Phase[]) {
    const s = setup(undefined, { t: evening() });
    const slept: number[] = [];
    let attempts = 0;
    const scouts: Phase[] = [];
    const deps: NightDeps = {
      ...s.deps,
      ...(phases === undefined ? {} : { phases }),
      sleep: async (ms) => void slept.push(ms),
      async scoutAndPlan(phase) {
        attempts++;
        const err = errors.shift();
        if (err !== undefined) throw err;
        scouts.push(phase);
        savePlan(s.config.stateDir, planUnits([], {}), phase);
        return {};
      },
    };
    return { s, deps, slept, scouts, attempts: () => attempts };
  }

  it('retries a network error or HTTP 5xx up to 5 times, a minute apart, then continues', async () => {
    const f = flaky([new TypeError('fetch failed'), new Error('Sonar request failed: HTTP 503 for x'), new Error('x', { cause: Object.assign(new Error('c'), { code: 'ECONNRESET' }) })], ['main']);
    expect(await runNight(f.deps)).toBe('succeeded');
    expect(f.slept).toEqual([60_000, 60_000, 60_000]);
    expect(f.scouts).toEqual(['main']);
    expect(f.s.events().filter((e) => e.event === 'scout_retry')).toHaveLength(3);
  });

  it('fails after 5 retries, and never retries a non-network error', async () => {
    const six = Array.from({ length: 6 }, () => new Error('Sonar request failed: HTTP 500 for x'));
    const a = flaky(six, ['main']);
    await expect(runNight(a.deps)).rejects.toThrow(/scout workflow/);
    expect(a.attempts()).toBe(6);
    expect(a.slept).toHaveLength(5);
    const b = flaky([new Error('Sonar request failed: HTTP 401 for x')], ['main']);
    await expect(runNight(b.deps)).rejects.toThrow();
    expect(b.attempts()).toBe(1);
    expect(b.slept).toEqual([]);
  });

  it('--phases runs only the listed phases (reserve alone)', async () => {
    const f = flaky([], ['reserve']);
    expect(await runNight(f.deps)).toBe('succeeded');
    expect(f.scouts).toEqual(['reserve']);
    expect(f.s.events().filter((e) => e.event === 'phase_start').map((e) => e.detail['phase'])).toEqual(['reserve']);
  });

  it('a passing preflight clears an infra-error streak left by an earlier attempt', async () => {
    const f = flaky([], ['main']);
    saveFixerState(f.s.config.stateDir, { night: nightKey(evening()), costUsd: 0, startedUnits: [], units: {}, infraStreak: 3 });
    const deps: NightDeps = { ...f.deps, async preflight() {} };
    expect(await runNight(deps)).toBe('succeeded');
    expect(loadFixerState(f.s.config.stateDir, nightKey(evening())).infraStreak).toBeUndefined();
  });
});

describe('superstep limit', () => {
  it('sizes the limit from the graph: 2 per unit, 2 more per follow-up round (max 2), plus a margin', () => {
    expect(maxSuperstepsFor(0)).toBeGreaterThanOrEqual(20);
    expect(maxSuperstepsFor(120)).toBe(2 * 120 + 2 * 2 * 120 + 20);
  });

  it('runs a 120-unit plan to the end (Omega\'s default limit of 64 would fail it)', async () => {
    const s = setup();
    const units = Array.from({ length: 120 }, (_, i) => ({ file: `src/main/java/U${i}.java`, slug: `U${i}` }));
    savePlan(s.config.stateDir, { units });
    expect(await runUnits(s.deps)).toBe('succeeded');
    expect(s.calls).toHaveLength(240);
    expect(s.events().map((e) => e.event)).not.toContain('omega_workflow_failed');
  }, 60_000); // 240 journaled tool steps write to disk
});

describe('preflight', () => {
  it('a failing preflight aborts the night before the Scout or any fix', async () => {
    const s = setup();
    let scouted = false;
    const deps: NightDeps = {
      ...s.deps,
      async scoutAndPlan() {
        scouted = true;
        return {};
      },
      async preflight() {
        throw new Error('mvn test fails on clean origin/main');
      },
    };
    expect(await runNight(deps)).toBe('infra_error');
    expect(scouted).toBe(false);
    expect(s.calls).toEqual([]);
    expect(s.events().find((e) => e.event === 'preflight_failed')?.detail['error']).toContain('mvn test fails');
  });
});

describe('time window', () => {
  const evening = () => new Date(2026, 2, 4, 22, 0);
  const morning = () => new Date(2026, 2, 5, 6, 31);

  it('finishes the current unit, starts no new one, still reaches the reporter, logs window_closed', async () => {
    const clock: Clock = { t: evening() };
    const s = setup(undefined, clock, (file) => {
      if (file === A) clock.t = morning();
    });
    expect(await runUnits(s.deps)).toBe('succeeded');
    expect(s.calls).toEqual([`fix:${A}`, `verify:${A}`]);
    const names = s.events().map((e) => e.event);
    expect(names.filter((n) => n === 'window_closed')).toHaveLength(1);
    expect(s.events().filter((e) => e.event === 'unit_skipped').map((e) => e.detail['file'])).toEqual([B, B]);
    expect(names).toContain('omega_finished'); // the graph still ran to its end
  });

  it('an open window skips nothing', async () => {
    const s = setup(undefined, { t: evening() });
    await runUnits(s.deps);
    expect(s.calls).toHaveLength(4);
    expect(s.events().map((e) => e.event)).not.toContain('window_closed');
  });

  it('a resume after the window closed does not start the interrupted unit late', async () => {
    const clock: Clock = { t: evening() };
    const s = setup(B, clock);
    expect(await runUnits(s.deps)).not.toBe('succeeded'); // fix A, verify A, fix B crashes
    clock.t = morning();
    s.calls.length = 0;
    expect(await runUnits(s.deps)).toBe('succeeded');
    expect(s.calls).toEqual([]); // B was never fixed, so it is skipped, not started late
    expect(s.events().map((e) => e.event)).toContain('window_closed');
  });
});

describe('night: main phase then test phase', () => {
  const evening = () => new Date(2026, 2, 4, 22, 0);
  const queue = [entry('a', A, 'pending'), entry('t', T, 'pending')];

  const R = 'src/main/java/R.java';

  function night(failFirstFixOn?: string, clock: Clock = { t: evening() }, onFix?: (file: string) => void, withReserve = false) {
    const s = setup(failFirstFixOn, clock, onFix);
    const scouts: Phase[] = [];
    const deps: NightDeps = {
      ...s.deps,
      async scoutAndPlan(phase) {
        scouts.push(phase);
        const plan =
          phase === 'reserve'
            ? planUnits(withReserve ? [entry('x', R, 'pending')] : [], {})
            : planUnits(queue, {}, PHASE_PREFIX[phase]);
        savePlan(s.config.stateDir, plan, phase);
        return { units: plan.units.length };
      },
    };
    return { ...s, deps, scouts };
  }

  it('runs the main units, scouts again for the test tier, then runs the test units', async () => {
    const s = night();
    expect(await runNight(s.deps)).toBe('succeeded');
    expect(s.scouts).toEqual(['main', 'test', 'reserve']);
    expect(s.calls).toEqual([`fix:${A}`, `verify:${A}`, `fix:${T}`, `verify:${T}`]);
    expect(s.events().filter((e) => e.event === 'phase_start').map((e) => e.detail['phase'])).toEqual(['main', 'test', 'reserve']);
    expect(loadPlan(s.config.stateDir, 'main')?.units.map((u) => u.file)).toEqual([A]);
    expect(existsSync(join(s.config.stateDir, 'plan-test.json'))).toBe(true);
    expect(loadPlan(s.config.stateDir, 'test')?.units.map((u) => u.file)).toEqual([T]);
    expect(existsSync(s.ckpt)).toBe(false);
    expect(existsSync(join(s.config.stateDir, 'checkpoint-test.json'))).toBe(false);
  });

  it('a crash in the test phase resumes there, without scouting or redoing the main phase', async () => {
    const s = night(T);
    expect(await runNight(s.deps)).not.toBe('succeeded');
    expect(existsSync(join(s.config.stateDir, 'checkpoint-test.json'))).toBe(true);
    s.calls.length = 0;
    expect(await runNight(s.deps)).toBe('succeeded');
    expect(s.calls).toEqual([`fix:${T}`, `verify:${T}`]);
    expect(s.scouts).toEqual(['main', 'test', 'reserve']);
    const resume = s.events().find((e) => e.event === 'omega_resume');
    expect(resume?.detail['phase']).toBe('test');
  });

  it('a window that closes during the main phase keeps the test phase from starting', async () => {
    const clock: Clock = { t: evening() };
    const s = night(undefined, clock, (file) => {
      if (file === A) clock.t = new Date(2026, 2, 5, 6, 31);
    });
    expect(await runNight(s.deps)).toBe('succeeded');
    expect(s.scouts).toEqual(['main']);
    expect(s.calls).toEqual([`fix:${A}`, `verify:${A}`]);
    const names = s.events().map((e) => e.event);
    expect(names).toContain('window_closed');
    expect(s.events().filter((e) => e.event === 'phase_start')).toHaveLength(1);
  });

  it('reserve phase: runs after the test phase while the window is open, with its own plan and checkpoint', async () => {
    const s = night(undefined, undefined, undefined, true);
    expect(await runNight(s.deps)).toBe('succeeded');
    expect(s.calls).toEqual([`fix:${A}`, `verify:${A}`, `fix:${T}`, `verify:${T}`, `fix:${R}`, `verify:${R}`]);
    expect(existsSync(join(s.config.stateDir, 'plan-reserve.json'))).toBe(true);
    expect(existsSync(join(s.config.stateDir, 'checkpoint-reserve.json'))).toBe(false);
    expect(s.events().filter((e) => e.event === 'phase_start').map((e) => e.detail['phase'])).toEqual(['main', 'test', 'reserve']);
  });

  it('reserve phase: a crash resumes in the reserve phase only', async () => {
    const s = night(R, undefined, undefined, true);
    expect(await runNight(s.deps)).not.toBe('succeeded');
    expect(existsSync(join(s.config.stateDir, 'checkpoint-reserve.json'))).toBe(true);
    s.calls.length = 0;
    expect(await runNight(s.deps)).toBe('succeeded');
    expect(s.calls).toEqual([`fix:${R}`, `verify:${R}`]);
    expect(s.events().filter((e) => e.event === 'omega_resume').map((e) => e.detail['phase'])).toEqual(['reserve']);
  });

  it('reserve phase: not started once the window has closed during the test phase', async () => {
    const clock: Clock = { t: evening() };
    const s = night(undefined, clock, (file) => {
      if (file === T) clock.t = new Date(2026, 2, 5, 6, 31);
    }, true);
    expect(await runNight(s.deps)).toBe('succeeded');
    expect(s.scouts).toEqual(['main', 'test']);
    expect(s.calls).not.toContain(`fix:${R}`);
    expect(s.events().find((e) => e.event === 'window_closed')?.detail['phase']).toBe('reserve');
  });

  it('calls the Reporter once, after both phases, with the night key', async () => {
    const s = night();
    const reported: string[] = [];
    const order: string[] = [];
    const deps: NightDeps = {
      ...s.deps,
      async fixUnit(file) {
        order.push(`fix:${file}`);
        return s.deps.fixUnit(file);
      },
      async report(n) {
        order.push('report');
        reported.push(n);
      },
    };
    await runNight(deps);
    expect(reported).toEqual([nightKey(new Date(2026, 2, 4, 22, 0))]);
    expect(order).toEqual([`fix:${A}`, `fix:${T}`, 'report']);
  });

  it('still reports when the night fails, and a Reporter failure is logged without changing the status', async () => {
    const s = night(A);
    let reports = 0;
    const deps: NightDeps = {
      ...s.deps,
      async report() {
        reports++;
        throw new Error('gh is down');
      },
    };
    expect(await runNight(deps)).not.toBe('succeeded');
    expect(reports).toBe(1);
    const failed = s.events().find((e) => e.event === 'report_failed');
    expect(failed?.detail['error']).toBe('gh is down');
  });

  it('a STOP file between the phases stops the night', async () => {
    const s = night(undefined, { t: evening() }, (file) => {
      if (file === A) writeFileSync(s.config.stopFile, '');
    });
    expect(await runNight(s.deps)).toBe('stopped');
    expect(s.scouts).toEqual(['main']);
  });
});

describe('reserve plan filter', () => {
  const e = (key: string, file: string, rule: string): QueueEntry => ({ ...entry(key, file, 'pending'), rule });
  const RULES = ['java:S108', 'java:S1186'];

  it('a test file verified in phase 2 with pending S108 issues gets its own reserve unit and branch', () => {
    const X = 'src/test/java/X.java';
    const q = [e('1', X, 'java:S125'), e('2', X, 'java:S108')];
    const units = { [X]: { branch: 'janitor/X', status: 'verified' as const } };
    const plan = planUnits(q, units, 'src/', { rules: RULES });
    expect(plan.units).toEqual([{ file: `reserve:${X}`, slug: 'reserve__src__test__java__X' }]);
    expect(unitBranch(plan.units[0]?.file ?? '')).toBe('janitor/reserve/src__test__java__X');
    expect(unitBranch(X)).toBe('janitor/src__test__java__X');
    // a settled reserve unit with only done entries is skipped, and main/test plans never contain reserve entries
    const doneQ = [{ ...e('2', X, 'java:S108'), status: 'done' as const }];
    expect(planUnits(doneQ, { [`reserve:${X}`]: { branch: 'r', status: 'verified' as const } }, 'src/', { rules: RULES }).units).toEqual([]);
    expect(planUnits(q, {}, 'src/test/').units.map((u) => u.file)).toEqual([X]);
    expect(planUnits([e('2', X, 'java:S108')], {}, 'src/test/').units).toEqual([]);
  });

  it('plans only reserve rules', () => {
    const q = [e('1', A, 'java:S108'), e('2', B, 'java:S1186'), e('3', 'src/test/java/X.java', 'java:S125')];
    expect(planUnits(q, {}, 'src/', { rules: RULES }).units.map((u) => u.file)).toEqual([`reserve:${A}`, `reserve:${B}`]);
  });
});
