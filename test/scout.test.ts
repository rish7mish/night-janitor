import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildQueue,
  classify,
  classifyAll,
  groupByFile,
  loadQueue,
  mergeQueue,
  saveQueue,
  summarize,
  toRelativePath,
  triage,
} from '../src/agents/scout.js';
import type { QueueEntry } from '../src/agents/scout.js';
import { buildTiers } from '../src/config.js';
import type { SonarIssue } from '../src/lib/sonar.js';
import { scoutScope } from '../src/agents/scout.js';
import { reserveTiers } from '../src/config.js';

const P = 'rish7mish_joda-time';
const tiers = buildTiers(false);
const cfg = { ruleTiers: tiers, sonarProject: P };
const none: ReadonlySet<string> = new Set();

function issue(key: string, rule: string, path: string, line?: number): SonarIssue {
  return { key, rule, component: `${P}:${path}`, message: 'm', ...(line === undefined ? {} : { line }) };
}
const MAIN = 'src/main/java/org/joda/A.java';

describe('classify', () => {
  it('SAFE: enabled tier, matching path, has line', () => {
    expect(classify(issue('1', 'java:S1125', MAIN, 3), MAIN, cfg, none).class).toBe('SAFE');
  });
  it('NEVER: rule not in any tier', () => {
    expect(classify(issue('1', 'java:S999', MAIN, 3), MAIN, cfg, none).class).toBe('NEVER');
  });
  it('NEVER: src/test while test tier is off', () => {
    const f = 'src/test/java/T.java';
    expect(classify(issue('1', 'java:S1130', f, 3), f, cfg, none).class).toBe('NEVER');
  });
  it('NEVER: tier rule but outside every tier path', () => {
    const f = 'docs/X.java';
    expect(classify(issue('1', 'java:S1125', f, 3), f, cfg, none).class).toBe('NEVER');
  });
  it('SAFE in test tier once enabled', () => {
    const f = 'src/test/java/T.java';
    const on = { ruleTiers: buildTiers(true), sonarProject: P };
    expect(classify(issue('1', 'java:S1130', f, 3), f, on, none).class).toBe('SAFE');
  });
  it('RISKY: no line number', () => {
    expect(classify(issue('1', 'java:S1125', MAIN), MAIN, cfg, none).class).toBe('RISKY');
  });
  it('RISKY: file touched by open janitor PR', () => {
    expect(classify(issue('1', 'java:S1125', MAIN, 3), MAIN, cfg, new Set([MAIN])).class).toBe('RISKY');
  });
  it('many issues in one file stay SAFE (no >3 rule)', () => {
    const issues = [1, 2, 3, 4, 5].map((n) => issue(`k${n}`, 'java:S1125', MAIN, n));
    expect(classifyAll(issues, cfg, none).every((c) => c.decision.class === 'SAFE')).toBe(true);
  });
  it('triage hook returns decision unchanged', () => {
    const d = { class: 'SAFE', reason: 'x' } as const;
    expect(triage(issue('1', 'java:S1125', MAIN, 1), '', d)).toBe(d);
  });
  it('toRelativePath strips the project prefix', () => {
    expect(toRelativePath(`${P}:a/b.java`, P)).toBe('a/b.java');
  });
});

function entry(key: string, file: string, line: number, status: QueueEntry['status'] = 'pending'): QueueEntry {
  return { key, rule: 'java:S1125', file, line, message: 'm', status, recheckBeforeFix: true };
}

describe('queue', () => {
  it('buildQueue keeps SAFE only, sorted by file then line descending, with recheck flag', () => {
    const classified = classifyAll(
      [
        issue('c', 'java:S1125', 'src/main/B.java', 1),
        issue('b', 'java:S1125', 'src/main/A.java', 9),
        issue('a', 'java:S1125', 'src/main/A.java', 2),
        issue('x', 'java:S999', 'src/main/A.java', 1),
      ],
      cfg,
      none,
    );
    const queue = buildQueue(classified);
    expect(queue.map((e) => e.key)).toEqual(['b', 'a', 'c']);
    expect(queue.every((e) => e.recheckBeforeFix)).toBe(true);
  });

  it('merge does not duplicate and is idempotent', () => {
    const fresh = [entry('a', 'f', 1), entry('b', 'f', 2)];
    const once = mergeQueue([], fresh);
    expect(mergeQueue(once, fresh)).toEqual(once);
    expect(once).toHaveLength(2);
  });

  it('merge keeps done/refused and never re-queues them', () => {
    const existing = [entry('a', 'f', 1, 'done'), entry('b', 'f', 2, 'refused')];
    const merged = mergeQueue(existing, [entry('a', 'f', 1), entry('b', 'f', 2), entry('c', 'f', 3)]);
    expect(merged.map((e) => [e.key, e.status])).toEqual([
      ['c', 'pending'],
      ['b', 'refused'],
      ['a', 'done'],
    ]);
  });

  it('merge drops pending entries no longer open', () => {
    expect(mergeQueue([entry('a', 'f', 1)], [])).toEqual([]);
  });

  it('groupByFile makes one unit per file, bottom-up line order, pending only', () => {
    const units = groupByFile([entry('3', 'B', 1), entry('2', 'A', 5), entry('1', 'A', 2), entry('d', 'A', 1, 'done')]);
    expect(units.map((u) => [u.file, u.entries.map((e) => e.key)])).toEqual([
      ['A', ['2', '1']],
      ['B', ['3']],
    ]);
  });

  it('save/load round-trips through queue.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nj-'));
    saveQueue(dir, [entry('a', 'f', 1)]);
    expect(loadQueue(dir)).toEqual([entry('a', 'f', 1)]);
    expect(readFileSync(join(dir, 'queue.json'), 'utf8')).toContain('"a"');
  });

  it('summarize counts by rule and class', () => {
    const s = summarize(classifyAll([issue('1', 'java:S1125', MAIN, 1), issue('2', 'java:S1125', MAIN)], cfg, none));
    expect(s.byRule['java:S1125']).toEqual({ SAFE: 1, RISKY: 1, NEVER: 0 });
    expect(s.totals).toEqual({ SAFE: 1, RISKY: 1, NEVER: 0 });
  });
});

describe('tier-aware merge', () => {
  const q = (key: string, rule: string, file: string): QueueEntry => ({ key, rule, file, line: 1, message: 'm', status: 'pending', recheckBeforeFix: true });
  const main = q('m', 'java:S125', 'src/main/A.java');
  const test = q('t', 'java:S125', 'src/test/T.java');
  const res = q('r', 'java:S108', 'src/main/A.java');

  it('a reserve scout pass leaves pending main/test entries untouched, and drops only its own vanished ones', () => {
    const scope = scoutScope({ ruleTiers: reserveTiers() });
    expect(mergeQueue([main, test, res], [], scope).map((e) => e.key)).toEqual(['m', 't']);
    const fresh = q('r2', 'java:S1186', 'src/test/T.java');
    expect(mergeQueue([main, test, res], [fresh], scope).map((e) => e.key).sort()).toEqual(['m', 'r2', 't']);
  });

  it('a main pass keeps reserve entries and (tier disabled) test entries; drops its own vanished ones', () => {
    const scope = scoutScope({ ruleTiers: buildTiers(false) });
    expect(mergeQueue([main, test, res], [], scope).map((e) => e.key).sort()).toEqual(['r', 't']);
  });

  it('a test pass with the test tier on drops only vanished test entries', () => {
    const scope = scoutScope({ ruleTiers: buildTiers(true) });
    expect(mergeQueue([main, test, res], [], scope).map((e) => e.key)).toEqual(['r']);
  });
});

describe('follow-up queueing', () => {
  it('only adds: pending entries of other files stay pending, new issues are added', async () => {
    const { queueFollowUpIssues } = await import('../src/fixerdeps.js');
    const dir = mkdtempSync(join(tmpdir(), 'nj-fu-'));
    const p = (key: string, file: string): QueueEntry => ({ key, rule: 'java:S125', file, line: 1, message: 'm', status: 'pending', recheckBeforeFix: true });
    saveQueue(dir, [p('a', 'src/main/A.java'), p('b', 'src/main/B.java'), p('c', 'src/test/T.java')]);
    queueFollowUpIssues(dir, 'src/main/A.java', [{ key: 'n1', rule: 'java:S125', component: 'p:src/main/A.java', line: 299, message: 'm' }]);
    const q = loadQueue(dir);
    expect(q.map((e) => [e.key, e.status]).sort()).toEqual([['a', 'pending'], ['b', 'pending'], ['c', 'pending'], ['n1', 'pending']]);
  });
});
