import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { saveFixerState } from '../src/lib/fixerstate.js';
import type { FixerState } from '../src/lib/fixerstate.js';
import { formatEvent, newState, parseArgs, parseLine, statusLine } from '../src/watch.js';
import type { FormatOptions } from '../src/watch.js';
import { computeReport } from '../src/agents/reporter.js';
import type { RunLogEntry } from '../src/lib/runlog.js';

const plain: FormatOptions = { emoji: false, color: false, time: () => '22:00:00' };
const fancy: FormatOptions = { emoji: true, color: true, time: () => '22:00:00' };
const ev = (event: string, detail: unknown, extra: Record<string, unknown> = {}, ts = '2026-12-20T13:07:29.000Z') =>
  parseLine(JSON.stringify({ ts, event, detail, ...extra })) as NonNullable<ReturnType<typeof parseLine>>;

describe('watch formatter', () => {
  it('formats a fixed issue with rule, file name only, seconds and cost', () => {
    const st = newState();
    formatEvent(ev('issue_start', { rule: 'java:S1125', file: 'src/main/java/org/joda/time/LocalDate.java', line: 4 }, { issueKey: 'k' }), st, plain);
    const out = formatEvent(ev('issue_outcome', { outcome: 'done', durationMs: 21409, costUsd: 0.0031 }, { issueKey: 'k' }), st, plain);
    expect(out).toBe('22:00:00 [fixed] fixed S1125 · LocalDate.java · 21s · $0.0031');
    expect(statusLine(st)).toContain('fixed 1 |');
  });

  it('prints emoji and colour, or the plain fallback', () => {
    const e = ev('supervisor_restart', { exitCode: 1, restart: 2, waitMs: 120000 });
    expect(formatEvent(e, newState(), fancy)).toBe('\u001b[31m22:00:00 💥 supervisor restart #2 (exit 1, wait 120s)\u001b[0m');
    expect(formatEvent(e, newState(), plain)).toBe('22:00:00 [restart] supervisor restart #2 (exit 1, wait 120s)');
  });

  it('formats guard rejects (counted), PRs, gate, tests, resume, stop and follow-ups', () => {
    const st = newState();
    const f = (e: string, d: unknown): string | undefined => formatEvent(ev(e, d), st, plain);
    expect(f('diff_guard', { verdict: 'reject', reason: 'test file: removed line 282 contains "assert"' })).toContain('declined: test file: removed line 282');
    expect(f('pr_created', { pr: 14 })).toContain('PR #14 created');
    expect(f('pr_reused', { pr: 8 })).toContain('PR #8 reused');
    expect(f('gate_result', { pr: 8, gate: 'OK', newIssues: 0 })).toContain('gate OK, PR #8');
    expect(f('gate_result', { pr: 9, gate: 'ERROR', newIssues: 2 })).toContain('gate ERROR');
    expect(f('test_count', { baseline: 10, count: 11 })).toContain('tests passed: 11');
    expect(f('omega_resume', { superstep: 6, phase: 'reserve' })).toContain('superstep 6');
    expect(f('stopped', { reason: 'max-prs', costUsd: 1.73 })).toContain('stopped: max-prs');
    expect(f('follow_up_start', { pr: 70, issues: ['S125@61'] })).toContain('PR #70: S125@61');
    expect(f('follow_up_result', { pr: 70, outcome: 'clean', rounds: 1, fixed: 2 })).toContain('clean');
  });

  it('skips noisy events and non-reject guard verdicts', () => {
    const st = newState();
    for (const name of ['classified', 'omega_step_started', 'omega_step_finished', 'omega_checkpoint', 'checkpoint', 'sonar_wait', 'unit_skipped', 'tirion']) {
      expect(formatEvent(ev(name, {}), st, plain)).toBeUndefined();
    }
    expect(formatEvent(ev('diff_guard', { verdict: 'ok', counted: 2 }), st, plain)).toBeUndefined();
    expect(formatEvent(ev('issue_outcome', { outcome: 'refused', reason: 'x' }), st, plain)).toBeUndefined();
  });

  it('tracks elapsed night time in the status line', () => {
    const st = newState();
    formatEvent(ev('phase_start', { phase: 'main' }, {}, '2026-12-20T13:00:00.000Z'), st, plain);
    formatEvent(ev('phase_start', { phase: 'test' }, {}, '2026-12-20T14:30:00.000Z'), st, plain);
    expect(statusLine(st)).toMatch(/^elapsed 1h30m \| fixed 0 \| PRs 0 \| declined 0 \| \$0\.00$/);
  });

  it('status line equals the Reporter numbers on the same log, and --phases filters', () => {
    const full = (event: string, detail: unknown, ts: string, extra: Record<string, unknown> = {}): RunLogEntry =>
      ({ ts, runId: 'r', pid: 1, step: 'fixer', agent: 'fixer', event, detail, ...extra }) as RunLogEntry;
    const A = 'src/main/java/A.java';
    const T = 'src/test/java/TestA.java';
    const log: RunLogEntry[] = [
      full('phase_start', { phase: 'main' }, '2026-12-20T13:00:00.000Z'),
      full('issue_start', { rule: 'java:S1125', file: A, line: 1 }, '2026-12-20T13:00:01.000Z', { issueKey: 'a' }),
      full('tirion', { costUsd: 0.25, timedOut: false }, '2026-12-20T13:00:02.000Z', { issueKey: 'a' }),
      full('issue_outcome', { outcome: 'done' }, '2026-12-20T13:00:03.000Z', { issueKey: 'a' }),
      full('unit_verdict', { file: A, status: 'verified', pr: 5 }, '2026-12-20T13:00:04.000Z', { step: 'verifier', agent: 'verifier' }),
      full('phase_start', { phase: 'test' }, '2026-12-20T14:00:00.000Z'),
      full('issue_start', { rule: 'java:S125', file: T, line: 1 }, '2026-12-20T14:00:01.000Z', { issueKey: 'b' }),
      full('tirion', { costUsd: 0.5, timedOut: false }, '2026-12-20T14:00:02.000Z', { issueKey: 'b' }),
      full('issue_outcome', { outcome: 'refused', reason: 'test file: removed line 3 contains "assert"' }, '2026-12-20T14:00:03.000Z', { issueKey: 'b' }),
      full('issue_start', { rule: 'java:S125', file: T, line: 9 }, '2026-12-20T14:00:04.000Z', { issueKey: 'c' }),
      full('issue_outcome', { outcome: 'done' }, '2026-12-20T14:00:05.000Z', { issueKey: 'c' }),
      full('unit_verdict', { file: T, status: 'verified', pr: 6 }, '2026-12-20T14:00:06.000Z', { step: 'verifier', agent: 'verifier' }),
    ];
    const run = (phases?: readonly string[]): string => {
      const st = newState(phases);
      for (const e of log) formatEvent(e, st, plain);
      return statusLine(st);
    };
    const r = computeReport(log, [], undefined, '').stats;
    expect(run()).toBe(`elapsed 1h00m | fixed ${r.fixed} | PRs ${r.prsReady} | declined ${r.refused} | ${r.costText}`);
    expect(run()).toBe('elapsed 1h00m | fixed 2 | PRs 2 | declined 1 | $0.75');
    expect(run(['main'])).toBe('elapsed 0h00m | fixed 1 | PRs 1 | declined 0 | $0.25');
    expect(run(['test'])).toContain('fixed 1 | PRs 1 | declined 1 | $0.50');
  });

  it('reads fixer.json like the Reporter (a verdict only in the state counts as a PR)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nj-watch-'));
    const file = 'src/main/java/Z.java';
    const log = [
      { ts: '2026-12-20T13:00:00.000Z', runId: 'r', pid: 1, step: 'night', agent: 'workflow', event: 'phase_start', detail: { phase: 'main' } },
      { ts: '2026-12-20T13:00:01.000Z', runId: 'r', pid: 1, step: 'fixer', agent: 'fixer', issueKey: 'z', event: 'issue_start', detail: { rule: 'java:S1125', file, line: 1 } },
      { ts: '2026-12-20T13:00:02.000Z', runId: 'r', pid: 1, step: 'fixer', agent: 'fixer', issueKey: 'z', event: 'issue_outcome', detail: { outcome: 'done' } },
    ] as RunLogEntry[];
    const state: FixerState = { night: '2026-12-20', costUsd: 0, startedUnits: [], units: { [file]: { branch: 'b', status: 'verified', prNumber: 9 } } };
    saveFixerState(dir, state);
    const run = (stateDir?: string): string => {
      const st = newState(undefined, stateDir);
      for (const e of log) formatEvent(e, st, plain);
      return statusLine(st);
    };
    const r = computeReport(log, [], state, '2026-12-20').stats;
    expect(run(dir)).toBe(`elapsed 0h00m | fixed ${r.fixed} | PRs ${r.prsReady} | declined ${r.refused} | ${r.costText}`);
    expect(run(dir)).toContain('PRs 1');
    expect(run()).toContain('PRs 0');
  });

  it('parses --phases', () => {
    expect(parseArgs(['--phases', 'main,test']).phases).toEqual(['main', 'test']);
    expect(parseArgs([]).phases).toBeUndefined();
    expect(() => parseArgs(['--phases', 'nope'])).toThrow();
  });

  it('ignores malformed lines and parses arguments', () => {
    expect(parseLine('{"ts":')).toBeUndefined();
    expect(parseLine('')).toBeUndefined();
    expect(parseArgs(['--replay', 'a.jsonl', '--speed', '60', '--no-emoji'])).toMatchObject({ replay: 'a.jsonl', speed: 60, emoji: false });
    expect(parseArgs([]).speed).toBe(600);
    expect(() => parseArgs(['--speed', '0'])).toThrow();
    expect(() => parseArgs(['--bogus'])).toThrow();
  });
});
