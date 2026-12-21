import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildIntroPrompt, computeReport, plainIntro, renderReport, runReporter, stripQuotes, validateIntro } from '../src/agents/reporter.js';
import type { ReporterDeps } from '../src/agents/reporter.js';
import { saveQueue } from '../src/agents/scout.js';
import type { QueueEntry } from '../src/agents/scout.js';
import { loadConfig } from '../src/config.js';
import { loadFixerState, saveFixerState } from '../src/lib/fixerstate.js';
import type { FixerState } from '../src/lib/fixerstate.js';
import { createGhIssues } from '../src/lib/github.js';
import type { IssueOps, IssueRef } from '../src/lib/github.js';
import type { Exec } from '../src/lib/proc.js';
import { readNightEvents, reportPath } from '../src/lib/reportio.js';
import { createRunLog } from '../src/lib/runlog.js';
import type { RunLogEntry } from '../src/lib/runlog.js';
import { parseSummaryCost } from '../src/lib/tirion.js';
import type { TirionResult } from '../src/lib/tirion.js';

const NIGHT = '2026-12-19';
const A = 'src/main/java/A.java';
const B = 'src/main/java/B.java';
const T = 'src/test/java/TestT.java';

interface Opts {
  step?: string;
  agent?: string;
  key?: string;
}
const ev = (ts: string, event: string, detail: unknown = null, o: Opts = {}): RunLogEntry => ({
  ts,
  runId: 'r',
  pid: 1,
  step: o.step ?? 'fixer',
  agent: o.agent ?? 'fixer',
  ...(o.key === undefined ? {} : { issueKey: o.key }),
  event,
  detail,
});
const wf: Opts = { step: 'night', agent: 'workflow' };
const omega: Opts = { step: 'omega', agent: 'workflow' };
const ver: Opts = { step: 'verifier', agent: 'verifier' };

/** One night: two phases, a crash + resume, refusals, a timeout, a needs-you unit, a closed window. */
const FIXTURE: RunLogEntry[] = [
  ev('2026-12-19T21:00:00.000Z', 'phase_start', { phase: 'main' }, wf),
  ev('2026-12-19T21:01:00.000Z', 'issue_start', { rule: 'java:S1905', file: A, line: 10 }, { key: 'k1' }),
  ev('2026-12-19T21:02:00.000Z', 'tirion', { attempt: 1, model: 'haiku', costUsd: 0.05, timedOut: false, exitCode: 0 }, { key: 'k1' }),
  ev('2026-12-19T21:03:00.000Z', 'issue_outcome', { outcome: 'done', commit: 'abc' }, { key: 'k1' }),
  ev('2026-12-19T21:04:00.000Z', 'issue_start', { rule: 'java:S1125', file: A, line: 100 }, { key: 'k2' }),
  ev('2026-12-19T21:05:00.000Z', 'tirion', { attempt: 1, model: 'haiku', costUsd: 0.04, timedOut: false, exitCode: 0 }, { key: 'k2' }),
  ev('2026-12-19T21:06:00.000Z', 'issue_outcome', { outcome: 'refused', reason: 'line 120 is outside +/-6 of issue line 100' }, { key: 'k2' }),
  ev('2026-12-19T21:07:00.000Z', 'issue_start', { rule: 'java:S1125', file: B, line: 100 }, { key: 'k3' }),
  ev('2026-12-19T21:08:00.000Z', 'tirion', { attempt: 1, model: 'haiku', costUsd: 0.06, timedOut: false, exitCode: 0 }, { key: 'k3' }),
  ev('2026-12-19T21:09:00.000Z', 'verify', { attempt: 1, exitCode: 1, timedOut: true, durationMs: 600000 }, { key: 'k3' }),
  ev('2026-12-19T21:10:00.000Z', 'issue_outcome', { outcome: 'refused', reason: 'line 130 is outside +/-6 of issue line 100' }, { key: 'k3' }),
  ev('2026-12-19T21:11:00.000Z', 'issue_start', { rule: 'java:S1905', file: B, line: 5 }, { key: 'k4' }),
  ev('2026-12-19T21:12:00.000Z', 'cost_unparsed', 'no $ amount', { key: 'k4' }),
  ev('2026-12-19T21:13:00.000Z', 'issue_outcome', { outcome: 'already-resolved', reason: 'NOT_PRESENT' }, { key: 'k4' }),
  ev('2026-12-19T23:10:00.000Z', 'omega_step_failed', { node: 'fix_B', attempt: 1, error: 'simulated crash' }, omega),
  ev('2026-12-19T23:12:00.000Z', 'omega_resume', { message: 'RESUME from superstep=4', phase: 'main', superstep: 4, next: [] }, omega),
  ev('2026-12-20T00:30:00.000Z', 'phase_start', { phase: 'test' }, wf),
  ev('2026-12-20T00:31:00.000Z', 'issue_start', { rule: 'java:S125', file: T, line: 5 }, { key: 'k5' }),
  ev('2026-12-20T00:32:00.000Z', 'tirion', { attempt: 1, model: 'haiku', costUsd: 0.03, timedOut: false, exitCode: 0 }, { key: 'k5' }),
  ev('2026-12-20T00:33:00.000Z', 'issue_outcome', { outcome: 'refused', reason: 'test count dropped (100 -> 99)' }, { key: 'k5' }),
  ev('2026-12-20T01:00:00.000Z', 'unit_verdict', { file: A, status: 'verified', pr: 1 }, ver),
  ev('2026-12-20T01:00:01.000Z', 'pr_created', { branch: 'b', pr: 1, url: 'https://github.com/rish7mish/joda-time/pull/1', draft: true }, ver),
  ev('2026-12-20T01:30:00.000Z', 'unit_verdict', { file: B, status: 'needs-you', reason: 'SonarQube analysis of this commit did not finish within 20 min', pr: 2 }, ver),
  ev('2026-12-20T04:31:00.000Z', 'window_closed', { phase: 'main', deadline: '2026-12-20T04:30:00.000Z' }, wf),
  // The Reporter's own events must never change the report.
  ev('2026-12-20T05:00:00.000Z', 'tirion', { access: 'manual', costUsd: 9 }, { step: 'reporter', agent: 'reporter' }),
];

const qEntry = (key: string, file: string, rule: string, status: QueueEntry['status']): QueueEntry => ({
  key, rule, file, line: 1, message: 'm', status, recheckBeforeFix: true,
});
const QUEUE = [qEntry('k1', A, 'java:S1905', 'done'), qEntry('k6', T, 'java:S125', 'pending')];

const report = () => computeReport(FIXTURE, QUEUE, undefined, NIGHT);

describe('computeReport', () => {
  it('headline numbers: time, outcomes by phase, PRs, cost, omega, window', () => {
    const s = report().stats;
    expect(s).toMatchObject({
      night: NIGHT,
      startedAt: '2026-12-19 21:00 UTC',
      endedAt: '2026-12-20 04:31 UTC',
      unattended: '7 h 31 min',
      unattendedMinutes: 451,
      fixed: 1,
      refused: 3,
      alreadyResolved: 1,
      skipped: 1,
      prsReady: 1,
      prsNeedYou: 1,
      costUsd: 0.18,
      costText: '$0.18',
      attemptsWithUnknownCost: 1,
      omegaResumes: 1,
      omegaCrashes: 1,
      windowClosed: true,
      timeouts: 2,
      problems: 4,
    });
    expect(s.byPhase.main).toEqual({ fixed: 1, refused: 2, alreadyResolved: 1, skipped: 0 });
    expect(s.byPhase.test).toEqual({ fixed: 0, refused: 1, alreadyResolved: 0, skipped: 1 });
  });

  it('ignores the Reporter\'s own events (cost 9 and the end time)', () => {
    expect(report().stats.costUsd).toBe(0.18);
    expect(report().stats.endedAt).toBe('2026-12-20 04:31 UTC');
  });

  it('per-rule rows are split by phase and include skipped queue entries', () => {
    const rows = report().details.rules.map((r) => [r.rule, r.phase, r.fixed, r.refused, r.alreadyResolved, r.skipped]);
    expect(rows).toEqual([
      ['java:S1125', 'main', 0, 2, 0, 0],
      ['java:S125', 'test', 0, 1, 0, 1],
      ['java:S1905', 'main', 1, 0, 1, 0],
    ]);
  });

  it('counts refusal reasons, grouping reasons that differ only by numbers', () => {
    expect(report().details.refusals).toEqual([
      { reason: 'line N is outside +/-N of issue line N', count: 2 },
      { reason: 'test count dropped (100 -> 99)', count: 1 },
    ]);
    expect(report().stats.topRefusals[0]?.count).toBe(2);
  });

  it('lists the crash and the resume with timestamps, and both timeouts', () => {
    const d = report().details;
    expect(d.omegaIncidents.map((i) => [i.ts, i.text])).toEqual([
      ['2026-12-19T23:10:00.000Z', 'Omega crash: step fix_B failed: simulated crash'],
      ['2026-12-19T23:12:00.000Z', 'Omega resumed (RESUME from superstep=4, phase main)'],
    ]);
    expect(d.timeouts.map((t) => t.text)).toEqual([
      'mvn test timed out on issue k3',
      `${B}: SonarQube analysis of this commit did not finish within 20 min`,
    ]);
  });

  it('PR links: from pr_created when logged, otherwise built for the fork', () => {
    expect(report().details.prs).toEqual([
      { file: A, status: 'verified', pr: 1, url: 'https://github.com/rish7mish/joda-time/pull/1' },
      { file: B, status: 'needs-you', pr: 2, url: 'https://github.com/rish7mish/joda-time/pull/2', reason: 'SonarQube analysis of this commit did not finish within 20 min' },
    ]);
  });

  it('fixer.json fills PR numbers and verdicts for files touched tonight only', () => {
    const events = [ev('2026-12-19T21:01:00.000Z', 'issue_start', { rule: 'r', file: A, line: 1 }, { key: 'k1' }), ev('2026-12-19T21:02:00.000Z', 'issue_outcome', { outcome: 'done' }, { key: 'k1' })];
    const state: FixerState = {
      night: NIGHT, costUsd: 3.2, startedUnits: [], units: { [A]: { branch: 'x', status: 'verified', prNumber: 9 }, [B]: { branch: 'y', status: 'verified', prNumber: 4 } },
    };
    const r = computeReport(events, [], state, NIGHT);
    expect(r.details.prs).toEqual([{ file: A, status: 'verified', pr: 9, url: 'https://github.com/rish7mish/joda-time/pull/9' }]);
    expect(r.details.counterUsd).toBe(3.2);
  });

  it('an empty night yields zeros, not NaN', () => {
    const r = computeReport([], [], undefined, NIGHT);
    expect(r.stats).toMatchObject({ fixed: 0, refused: 0, unattendedMinutes: 0, costUsd: 0, problems: 0 });
    expect(renderReport(r, 'x')).toContain('Nothing: no needs-you units');
  });
});

describe('repeated events and follow-ups', () => {
  const stopEvents: RunLogEntry[] = [
    ev('2026-12-19T22:00:00.000Z', 'stopped', { reason: 'stop-file', costUsd: 1, unitsStarted: 2 }),
    ev('2026-12-19T22:00:01.000Z', 'stopped', 'stop file ./STOP present', wf),
    ev('2026-12-19T22:00:02.000Z', 'stopped', { reason: 'stop-file' }),
    ...['U1', 'U2', 'U3'].flatMap((u, i) => [
      ev(`2026-12-19T22:00:0${3 + i}.000Z`, 'unit_skipped', { file: `src/main/java/${u}.java`, step: 'fix', reason: 'stopped' }, wf),
      ev(`2026-12-19T22:00:0${3 + i}.500Z`, 'unit_skipped', { file: `src/main/java/${u}.java`, step: 'verify', reason: 'stopped' }, wf),
    ]),
  ];

  it('collapses repeated stop events into one line with the number of units not started', () => {
    const r = computeReport(stopEvents, [], undefined, NIGHT);
    expect(r.details.stops).toHaveLength(1);
    expect(r.details.unitsNotStarted).toBe(3);
    const md = renderReport(r, 'x');
    expect(md).toContain('- Stopped by STOP file (x3, last at 2026-12-19 22:00:02 UTC) at 2026-12-19 22:00:00 UTC, 3 units not started');
    expect(md.match(/Stopped by STOP file/g)?.length).toBeLessThanOrEqual(2); // stops list + timeline, once each
  });

  it('collapses identical timeline and timeout entries', () => {
    const same = (ts: string) => ev(ts, 'verify', { timedOut: true }, { key: 'k' });
    const r = computeReport([same('2026-12-19T22:00:00.000Z'), same('2026-12-19T22:05:00.000Z')], [], undefined, NIGHT);
    expect(r.details.timeouts).toHaveLength(1);
    expect(r.details.timeouts[0]?.text).toContain('x2');
    expect(r.stats.timeouts).toBe(2);
  });

  it('sums issues fixed after SonarQube feedback and shows them in the headline numbers', () => {
    const events = [
      ev('2026-12-19T22:00:00.000Z', 'follow_up_result', { outcome: 'clean', rounds: 1, fixed: 1 }, ver),
      ev('2026-12-19T23:00:00.000Z', 'follow_up_result', { outcome: 'round-limit', rounds: 2, fixed: 2 }, ver),
    ];
    const r = computeReport(events, [], undefined, NIGHT);
    expect(r.stats.fixedAfterFeedback).toBe(3);
    expect(renderReport(r, 'x')).toContain('| Fixed after SonarQube feedback | 3 |');
  });
});

describe('reserve phase in the report', () => {
  it('shows the reserve rules as their own phase in the per-rule table and the phase counts', () => {
    const events = [
      ev('2026-12-20T03:00:00.000Z', 'phase_start', { phase: 'reserve' }, wf),
      ev('2026-12-20T03:01:00.000Z', 'issue_start', { rule: 'java:S1186', file: A, line: 3 }, { key: 'e1' }),
      ev('2026-12-20T03:02:00.000Z', 'issue_outcome', { outcome: 'done' }, { key: 'e1' }),
      ev('2026-12-20T03:03:00.000Z', 'issue_start', { rule: 'java:S108', file: T, line: 3 }, { key: 'e2' }),
      ev('2026-12-20T03:04:00.000Z', 'issue_outcome', { outcome: 'refused', reason: 'only added comment lines' }, { key: 'e2' }),
    ];
    const r = computeReport(events, [], undefined, NIGHT);
    expect(r.stats.byPhase.reserve).toEqual({ fixed: 1, refused: 1, alreadyResolved: 0, skipped: 0 });
    expect(r.stats.byPhase.main.fixed).toBe(0);
    expect(r.details.rules.map((x) => [x.rule, x.phase])).toEqual([['java:S108', 'reserve'], ['java:S1186', 'reserve']]);
    const md = renderReport(r, 'x');
    expect(md).toContain('Phase start: reserve');
    expect(md).toContain('| java:S1186 | reserve | 1 | 0 | 0 | 0 |');
    expect(md).toContain('0 / 0 / 1');
  });
});

describe('renderReport', () => {
  const md = renderReport(report(), 'INTRO TEXT');

  it('has the sections in the requested order', () => {
    const order = ['INTRO TEXT', '## Headline\n', '## Highlights', '## Headline numbers', '## Needs you', '## Needs attention', '## Declined by safety guards', '## Per-rule table', '## Timeline', '## Cost'].map((h) => md.indexOf(h));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(md.startsWith('# Night Janitor morning report - 2026-12-19')).toBe(true);
  });

  it('links PRs and states every failure', () => {
    expect(md).toContain('[#1](https://github.com/rish7mish/joda-time/pull/1)');
    expect(md).toContain('[#2](https://github.com/rish7mish/joda-time/pull/2)');
    expect(md).toContain('2 x line N is outside +/-N of issue line N');
    expect(md).toContain('2026-12-19 23:10:00 UTC: Omega crash: step fix_B failed: simulated crash');
    expect(md).toContain('2026-12-19 23:12:00 UTC: Omega resumed');
    expect(md).toContain('mvn test timed out on issue k3');
    expect(md).toContain('Window closed (deadline 2026-12-20 04:30 UTC)');
    expect(md).toContain('Phase start: test');
    expect(md).toContain('1 attempt(s) printed no readable cost');
    expect(md).not.toContain('Nothing: no needs-you units');
  });

  it('uses the new wording and never calls guard refusals or queued issues problems', () => {
    expect(md).toContain('## Declined by safety guards (3)');
    expect(md).toContain('| Declined by safety guards | 3 |');
    expect(md).toContain('| Queued for next night | 1 |');
    expect(md).not.toContain('Issues refused');
    expect(md).not.toContain('Skipped');
    expect(md).toContain('- line window (change too far from the issue line): 2');
    expect(md).toContain('- other checks (test count, other file touched, size limit): 1');
    expect(md).toContain('**Fixed 1 issue(s)**');
    expect(md).toContain('3 declined by safety guards, 1 queued for the next night');
  });

  it('breaks refusals down by guard and lists guard catches and follow-ups in Highlights', () => {
    const events = [
      ev('2026-12-19T22:00:00.000Z', 'issue_start', { rule: 'java:S5778', file: T, line: 5 }, { key: 'a' }),
      ev('2026-12-19T22:00:01.000Z', 'issue_outcome', { outcome: 'refused', reason: 'test file: removed line 5 contains "assert"' }, { key: 'a' }),
      ev('2026-12-19T22:00:02.000Z', 'issue_start', { rule: 'java:S108', file: A, line: 5 }, { key: 'b' }),
      ev('2026-12-19T22:00:03.000Z', 'issue_outcome', { outcome: 'refused', reason: 'reserve rule java:S108: only added comment lines are allowed, but a line was removed or changed (line 5)' }, { key: 'b' }),
      ev('2026-12-19T22:00:04.000Z', 'issue_start', { rule: 'java:S1905', file: A, line: 5 }, { key: 'c' }),
      ev('2026-12-19T22:00:05.000Z', 'issue_outcome', { outcome: 'refused', reason: 'tirion said NOT_PRESENT but changed files' }, { key: 'c' }),
      ev('2026-12-19T22:00:06.000Z', 'follow_up_result', { pr: 7, outcome: 'clean', rounds: 2, fixed: 3 }, ver),
    ];
    const r = computeReport(events, [], undefined, NIGHT);
    expect(r.stats.guards).toEqual({ assertFail: 1, commentOnly: 1, lineWindow: 0, notPresentChanged: 1, other: 0 });
    const out = renderReport(r, 'x');
    expect(out).toContain('- SonarQube follow-up: PR #7 got 3 extra fix(es) over 2 round(s).');
    expect(out).toContain('- Guard catch: assert/fail guard on test files stopped 1 unwanted change(s).');
    expect(out).toContain('- Guard catch: comment-only guard for the reserve phase stopped 1 unwanted change(s).');
    expect(out).toContain('- Guard catch: Tirion said NOT_PRESENT but changed files stopped 1 unwanted change(s).');
  });

  it('names the stop reason plainly and does not count refusals or queued issues as problems', () => {
    const events = [
      ev('2026-12-19T19:51:00.000Z', 'issue_start', { rule: 'r', file: A, line: 1 }, { key: 'a' }),
      ev('2026-12-19T19:52:00.000Z', 'issue_outcome', { outcome: 'refused', reason: 'line 9 is outside +/-6 of issue line 1' }, { key: 'a' }),
      ev('2026-12-19T19:51:30.000Z', 'stopped', { reason: 'max-prs', unitsStarted: 150 }),
    ];
    const r = computeReport(events, [qEntry('q', A, 'r', 'pending')], undefined, NIGHT);
    expect(r.stats.problems).toBe(0);
    expect(r.stats.stopText).toBe('stopped at the 150-PR safety cap at 01:21 IST');
    expect(renderReport(r, 'x')).toContain('The run stopped at the 150-PR safety cap at 01:21 IST.');
  });

  it('per-rule table has a total row', () => {
    expect(md).toContain('| java:S1125 | main | 0 | 2 | 0 | 0 |');
    expect(md).toContain('| **Total** | | 1 | 3 | 1 | 1 |');
  });
});

describe('intro validation', () => {
  const stats = report().stats;
  const good = 'Good morning! Night Janitor ran for 7 h 31 min and fixed 1 issue. 3 were refused and 1 PR needs you, so please read what went wrong below.';

  it('accepts text whose numbers are all in the stats, and drops the trailing cost line', () => {
    expect(validateIntro(good, stats)).toEqual({ ok: true, text: good });
    expect(validateIntro(`${good}\ntirion: completed in 3.1s $0.03`, stats)).toEqual({ ok: true, text: good });
    expect(validateIntro(`Good morning! The Fixer spent $0.18 tonight.\ntirion: completed in 3.1s $0.03`, stats).ok).toBe(true);
  });

  it('rejects a number that is not in the stats', () => {
    const v = validateIntro(good.replace('fixed 1 issue', 'fixed 42 issues'), stats);
    expect(v).toMatchObject({ ok: false });
    expect((v as { reason: string }).reason).toContain('42');
    expect(validateIntro('Good morning! It cost $0.20. Please read below.', stats).ok).toBe(false);
  });

  it('rejects spelled-out numbers, a clean-night claim despite problems, and a wrong length', () => {
    expect(validateIntro('Good morning! Three PRs are ready. Please read below.', stats).ok).toBe(false);
    expect(validateIntro('Good morning! Everything went smoothly. No problems at all. Enjoy.', stats).ok).toBe(false);
    expect(validateIntro('Hi.', stats).ok).toBe(false);
    expect(validateIntro('', stats).ok).toBe(false);
  });

  it('allows a clean-night claim when the stats have no problems', () => {
    const clean = computeReport([], [], undefined, NIGHT).stats;
    expect(validateIntro('Good morning! Everything went smoothly. No problems tonight.', clean).ok).toBe(true);
  });

  it('the prompt carries the stats JSON and the no-new-numbers rule', () => {
    const p = buildIntroPrompt(stats);
    expect(p).toContain('"fixed": 1');
    expect(p).toContain('ONLY numbers that appear in the JSON');
  });

  it('the plain template uses only stats numbers', () => {
    const allowed = new Set(JSON.stringify(stats).match(/\d+(?:\.\d+)?/g)?.map(Number));
    for (const n of plainIntro(stats).match(/\d+(?:\.\d+)?/g)?.map(Number) ?? []) expect(allowed.has(n)).toBe(true);
  });
});

describe('intro validation: no super-linear regex (S8786)', () => {
  const stats = report().stats;

  it('stripQuotes keeps the old behaviour', () => {
    expect(stripQuotes('"hi"')).toBe('hi');
    expect(stripQuotes('`\'hi there\'`')).toBe('hi there');
    expect(stripQuotes('say "hi" now')).toBe('say "hi" now');
    expect(stripQuotes('"""')).toBe('');
    expect(stripQuotes('')).toBe('');
  });

  it('long adversarial inputs finish quickly', () => {
    const n = 200_000;
    const inputs = [`a${'"'.repeat(n)}b`, `${'"'.repeat(n)}a${'"'.repeat(n)}`, `${'\'`'.repeat(n)}x ${'"'.repeat(n)}y`, '"'.repeat(n)];
    const t0 = Date.now();
    for (const s of inputs) {
      stripQuotes(s);
      expect(validateIntro(s, stats).ok).toBe(false);
    }
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(stripQuotes(`a${'"'.repeat(n)}b`)).toHaveLength(n + 2);
    expect(stripQuotes(`${'"'.repeat(n)}a${'"'.repeat(n)}`)).toBe('a');
  });
});

describe('log selection', () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'nj-rep-'));
    const config = { ...loadConfig({}), stateDir: join(dir, 'state'), runsDir: join(dir, 'runs') };
    mkdirSync(config.runsDir, { recursive: true });
    const write = (label: string, events: RunLogEntry[]) => {
      const byDay = new Map<string, RunLogEntry[]>();
      for (const e of events) byDay.set(e.ts.slice(0, 10), [...(byDay.get(e.ts.slice(0, 10)) ?? []), e]);
      for (const [day, list] of byDay) writeFileSync(join(config.runsDir, `${day}-${label}.jsonl`), `${list.map((e) => JSON.stringify(e)).join('\n')}\n`, { flag: 'a' });
    };
    return { dir, config, write };
  }

  it('reads a night spanning two files and drops events of the neighbouring night', () => {
    const s = setup();
    s.write('night', [...FIXTURE, ev('2026-12-19T08:00:00.000Z', 'issue_outcome', { outcome: 'done' }, { key: 'last-night' })]);
    const events = readNightEvents(s.config.runsDir, NIGHT);
    expect(events).toHaveLength(FIXTURE.length);
    expect(events.some((e) => e.issueKey === 'last-night')).toBe(false);
  });

  it('a rehearsal log in the same night key is ignored by the Reporter', () => {
    const s = setup();
    s.write('night', FIXTURE);
    s.write('rehearsal', [
      ev('2026-12-19T20:00:00.000Z', 'phase_start', { phase: 'main' }, wf),
      ev('2026-12-19T20:01:00.000Z', 'issue_start', { rule: 'java:S1905', file: A, line: 1 }, { key: 'r1' }),
      ev('2026-12-19T20:02:00.000Z', 'tirion', { costUsd: 5 }, { key: 'r1' }),
      ev('2026-12-19T20:03:00.000Z', 'issue_outcome', { outcome: 'done' }, { key: 'r1' }),
      ev('2026-12-20T09:00:00.000Z', 'omega_resume', { message: 'x' }, omega),
    ]);
    const events = readNightEvents(s.config.runsDir, NIGHT);
    expect(events).toHaveLength(FIXTURE.length);
    const r = computeReport(events, QUEUE, undefined, NIGHT);
    expect(r.stats).toMatchObject({ startedAt: '2026-12-19 21:00 UTC', endedAt: '2026-12-20 04:31 UTC', unattendedMinutes: 451, fixed: 1, costUsd: 0.18, omegaResumes: 1 });
  });
});

// ---- runReporter with mocks ----

const tirionResult = (stdout: string, exitCode = 0): TirionResult => ({ exitCode, stdout, stderr: '', timedOut: false, durationMs: 5 });
const GOOD_INTRO = 'Good morning! Night Janitor ran for 7 h 31 min and fixed 1 issue. 3 were refused and 1 PR needs you, so please read what went wrong below.';

class FakeIssues implements IssueOps {
  issues: IssueRef[] = [];
  calls: string[] = [];
  bodies: string[] = [];
  fail = false;
  async findIssue(title: string) {
    this.calls.push(`find:${title}`);
    if (this.fail) throw new Error('gh is down');
    return this.issues.find((i) => i.title === title);
  }
  async createIssue(title: string, bodyFile: string) {
    this.calls.push(`create:${title}`);
    this.bodies.push(readFileSync(bodyFile, 'utf8'));
    const issue = { number: this.issues.length + 10, url: `https://github.com/rish7mish/joda-time/issues/${this.issues.length + 10}`, title };
    this.issues.push(issue);
    return issue;
  }
  async updateIssue(issue: number, title: string, bodyFile: string) {
    this.calls.push(`update:${issue}:${title}`);
    this.bodies.push(readFileSync(bodyFile, 'utf8'));
  }
}

function reporterSetup(intro?: ReporterDeps['intro'], withIssues = true) {
  const dir = mkdtempSync(join(tmpdir(), 'nj-run-'));
  const config = { ...loadConfig({}), stateDir: join(dir, 'state'), runsDir: join(dir, 'runs') };
  mkdirSync(config.runsDir, { recursive: true });
  saveQueue(config.stateDir, QUEUE);
  const byDay = new Map<string, RunLogEntry[]>();
  for (const e of FIXTURE) byDay.set(e.ts.slice(0, 10), [...(byDay.get(e.ts.slice(0, 10)) ?? []), e]);
  for (const [day, list] of byDay) writeFileSync(join(config.runsDir, `${day}-night.jsonl`), `${list.map((e) => JSON.stringify(e)).join('\n')}\n`);
  saveFixerState(config.stateDir, { night: NIGHT, costUsd: 1, startedUnits: [], units: {} });
  const runLog = createRunLog(config.runsDir, 'rep', () => new Date('2026-12-20T05:30:00.000Z'), 'night');
  const issues = new FakeIssues();
  const deps: ReporterDeps = { config, runLog, ...(intro === undefined ? {} : { intro }), ...(withIssues ? { issues } : {}) };
  const events = () => readFileSync(runLog.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as RunLogEntry);
  return { deps, config, issues, events };
}

describe('runReporter: the Tirion intro', () => {
  it('says "intro cost not reported" when the summary has no $ amount, and not in the headline', async () => {
    const s = reporterSetup(async () => tirionResult(`${GOOD_INTRO}\ntirion: completed in 3.1s`));
    const r = await runReporter(s.deps, NIGHT);
    expect(r.introCostReported).toBe(false);
    expect(r.markdown).toContain('- Report intro: intro cost not reported.');
    expect(r.markdown.split('## Headline numbers')[0]).not.toMatch(/cost/i);
  });

  it('uses a valid intro, writes the markdown, logs and counts the Tirion cost', async () => {
    const accesses: string[] = [];
    const s = reporterSetup(async (_p, access) => (accesses.push(access), tirionResult(`${GOOD_INTRO}\ntirion: completed in 3.1s $0.02`)));
    const r = await runReporter(s.deps, NIGHT);
    expect(r.introSource).toBe('tirion');
    expect(accesses).toEqual(['manual']);
    expect(r.path).toBe(reportPath(s.config.runsDir, NIGHT));
    expect(readFileSync(r.path, 'utf8')).toContain(GOOD_INTRO);
    expect(r.introCostUsd).toBe(0.02);
    expect(loadFixerState(s.config.stateDir, NIGHT).costUsd).toBeCloseTo(1.02);
    // the log file also holds the fixture's decoy Reporter event (cost 9); the call just made is the last one
    const tirion = s.events().filter((e) => e.event === 'tirion' && e.agent === 'reporter').at(-1);
    expect(tirion).toMatchObject({ step: 'reporter', agent: 'reporter', detail: { access: 'manual', costUsd: 0.02 } });
  });

  it('reads the cost only from Tirion\'s summary line, never from the model text', async () => {
    const s = reporterSetup(async () => tirionResult(`${GOOD_INTRO}\n$9.99`));
    const r = await runReporter(s.deps, NIGHT);
    expect(r.introCostUsd).toBe(0);
    expect(loadFixerState(s.config.stateDir, NIGHT).costUsd).toBe(1);
    expect(parseSummaryCost('It cost $5.00 she said\n$7.00')).toBeUndefined();
    expect(parseSummaryCost('hi\ntirion: completed in 12s, 3 turns, $0.04')).toBe(0.04);
    expect(buildIntroPrompt(report().stats)).toContain('field names');
  });

  it('drops an intro with an invented number and uses the template; the reason is logged', async () => {
    const s = reporterSetup(async () => tirionResult('Good morning! It fixed 42 issues overnight. Have a great day.\ntirion: completed in 3.1s $0.02'));
    const r = await runReporter(s.deps, NIGHT);
    expect(r.introSource).toBe('template');
    expect(r.introRejected).toContain('42');
    const md = readFileSync(r.path, 'utf8');
    expect(md).not.toContain('42 issues');
    expect(md).toContain(plainIntro(r.report.stats));
    expect(s.events().find((e) => e.event === 'intro_rejected')?.detail).toMatchObject({ usedTemplate: true });
    expect(loadFixerState(s.config.stateDir, NIGHT).costUsd).toBeCloseTo(1.02); // the spend still counts
  });

  it('tries workspace access when manual access fails, and falls back to the template when both fail', async () => {
    const accesses: string[] = [];
    const s = reporterSetup(async (_p, access) => (accesses.push(access), tirionResult('boom', 1)));
    const r = await runReporter(s.deps, NIGHT);
    expect(accesses).toEqual(['manual', 'workspace']);
    expect(r.introSource).toBe('template');
    expect(r.introRejected).toContain('exited with 1');
  });

  it('a throwing Tirion call never fails the report', async () => {
    const s = reporterSetup(async () => {
      throw new Error('spawn failed');
    });
    const r = await runReporter(s.deps, NIGHT);
    expect(r.introSource).toBe('template');
    expect(existsSync(r.path)).toBe(true);
    expect(s.events().map((e) => e.event)).toContain('intro_failed');
  });

  it('without an intro runner (--no-intro) no Tirion call is made', async () => {
    const s = reporterSetup(undefined);
    const r = await runReporter(s.deps, NIGHT);
    expect(r.introSource).toBe('template');
    expect(r.introCostUsd).toBe(0);
  });

  it('re-running changes nothing: the Reporter\'s own log events do not feed the next report', async () => {
    const s = reporterSetup(async () => tirionResult(`${GOOD_INTRO}\ntirion: completed in 3.1s $0.02`));
    const first = await runReporter(s.deps, NIGHT);
    const second = await runReporter(s.deps, NIGHT);
    // Only fixer.json's running counter moves (it correctly includes the first run's intro cost).
    expect(second.report.stats).toEqual(first.report.stats);
    expect({ ...second.report.details, counterUsd: 0 }).toEqual({ ...first.report.details, counterUsd: 0 });
    expect(second.report.details.counterUsd).toBeCloseTo(1.02);
  });
});

describe('runReporter: GitHub issue idempotency', () => {
  const TITLE = 'Night Janitor morning report - 2026-12-19';

  it('creates the issue once, then updates the same one on a re-run', async () => {
    const s = reporterSetup();
    const first = await runReporter(s.deps, NIGHT);
    const second = await runReporter(s.deps, NIGHT);
    expect(first.issue).toMatchObject({ action: 'created', number: 10 });
    expect(second.issue).toMatchObject({ action: 'updated', number: 10 });
    expect(s.issues.issues).toHaveLength(1);
    expect(s.issues.calls).toEqual([`find:${TITLE}`, `create:${TITLE}`, `find:${TITLE}`, `update:10:${TITLE}`]);
    expect(s.issues.bodies[0]).toBe(readFileSync(first.path, 'utf8'));
  });

  it('another date gets its own issue', async () => {
    const s = reporterSetup();
    await runReporter(s.deps, NIGHT);
    await runReporter(s.deps, '2026-12-20');
    expect(s.issues.issues.map((i) => i.title)).toEqual([TITLE, 'Night Janitor morning report - 2026-12-20']);
  });

  it('a gh failure is reported but the markdown file is still written', async () => {
    const s = reporterSetup();
    s.issues.fail = true;
    const r = await runReporter(s.deps, NIGHT);
    expect(r.issueError).toBe('gh is down');
    expect(r.issue).toBeUndefined();
    expect(existsSync(r.path)).toBe(true);
    expect(s.events().map((e) => e.event)).toContain('issue_failed');
  });

  it('without an issue client (--no-issue) only the file is written', async () => {
    const s = reporterSetup(undefined, false);
    const r = await runReporter(s.deps, NIGHT);
    expect(r.issue).toBeUndefined();
    expect(existsSync(r.path)).toBe(true);
  });

  it('a past night leaves fixer.json untouched', async () => {
    const s = reporterSetup(async () => tirionResult(`${GOOD_INTRO}\ntirion: completed in 3.1s $0.02`));
    await runReporter(s.deps, '2026-12-01');
    expect(loadFixerState(s.config.stateDir, NIGHT).costUsd).toBe(1);
  });
});

describe('rehearsal report', () => {
  it('reads that label\'s logs, writes <date>-rehearsal-report.md and never touches GitHub, even with an issue client', async () => {
    const s = reporterSetup();
    const rehearsal = [
      ev('2026-12-19T20:00:00.000Z', 'phase_start', { phase: 'main' }, wf),
      ev('2026-12-19T20:01:00.000Z', 'issue_start', { rule: 'java:S1905', file: A, line: 1 }, { key: 'r1' }),
      ev('2026-12-19T20:02:00.000Z', 'issue_outcome', { outcome: 'done' }, { key: 'r1' }),
    ];
    writeFileSync(join(s.config.runsDir, '2026-12-19-rehearsal.jsonl'), `${rehearsal.map((e) => JSON.stringify(e)).join('\n')}\n`);
    const r = await runReporter(s.deps, NIGHT, 'rehearsal');
    expect(r.path).toBe(join(s.config.runsDir, '2026-12-19-rehearsal-report.md'));
    expect(existsSync(r.path)).toBe(true);
    expect(r.report.stats).toMatchObject({ fixed: 1, startedAt: '2026-12-19 20:00 UTC' });
    expect(r.issue).toBeUndefined();
    expect(s.issues.calls).toEqual([]);
    expect(existsSync(reportPath(s.config.runsDir, NIGHT))).toBe(false); // the official file is untouched
  });
});

describe('gh issue commands', () => {
  function recorder(listOut = '[]') {
    const seen: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      seen.push([cmd, ...args]);
      const out = args[1] === 'list' ? listOut : args[1] === 'create' ? 'https://github.com/rish7mish/joda-time/issues/12\n' : '';
      return { exitCode: 0, stdout: out, stderr: '', timedOut: false };
    };
    return { seen, exec };
  }

  it('every command carries --repo rish7mish/joda-time and bodies go through --body-file', async () => {
    const { seen, exec } = recorder(JSON.stringify([{ number: 3, title: 'other', url: 'u' }, { number: 5, title: 'Night Janitor morning report - 2026-12-19', url: 'https://github.com/rish7mish/joda-time/issues/5' }]));
    const gh = createGhIssues(exec, '.', {});
    expect(await gh.findIssue('Night Janitor morning report - 2026-12-19')).toMatchObject({ number: 5 });
    expect(await gh.findIssue('Night Janitor morning report - 2026-12-20')).toBeUndefined();
    expect(await gh.createIssue('t', 'runs/x.md')).toEqual({ number: 12, url: 'https://github.com/rish7mish/joda-time/issues/12', title: 't' });
    await gh.updateIssue(5, 't', 'runs/x.md');
    expect(seen).toHaveLength(4);
    for (const call of seen) {
      expect(call[0]).toBe('gh');
      expect(call[call.indexOf('--repo') + 1]).toBe('rish7mish/joda-time');
    }
    expect(seen[2]).toEqual(expect.arrayContaining(['issue', 'create', '--body-file', 'runs/x.md']));
    expect(seen[2]).not.toContain('--body');
    expect(seen[3]).toEqual(expect.arrayContaining(['issue', 'edit', '5', '--body-file', 'runs/x.md']));
  });

  it('refuses any other repo', () => {
    const { exec } = recorder();
    expect(() => createGhIssues(exec, '.', {}, 'JodaOrg/joda-time')).toThrow(/Refusing/);
  });
});
