import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analysisFreshness, buildPrBody, prTitle, verifyUnit, verifyUnitStep, VERIFIED_COMMENT } from '../src/agents/verifier.js';
import type { SonarPrApi, VerifierDeps } from '../src/agents/verifier.js';
import { loadQueue, saveQueue } from '../src/agents/scout.js';
import type { QueueEntry } from '../src/agents/scout.js';
import { loadConfig } from '../src/config.js';
import { loadFixerState, nightKey, saveFixerState } from '../src/lib/fixerstate.js';
import type { GitOps, PushOps } from '../src/lib/git.js';
import { createGh } from '../src/lib/github.js';
import type { Exec } from '../src/lib/proc.js';
import { mvnTestCommand } from '../src/lib/proc.js';
import { createRunLog } from '../src/lib/runlog.js';
import type { SonarIssue, SonarPr } from '../src/lib/sonar.js';

const FILE = 'src/main/java/org/joda/time/Partial.java';
const BOT = loadConfig({}).gitEmail;
const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const T0 = Date.parse('2026-03-04T10:00:00Z');

const done = (key: string, line: number): QueueEntry => ({
  key, rule: 'java:S1905', file: FILE, line, message: 'm', status: 'done', recheckBeforeFix: true, commit: `${key}${'0'.repeat(30)}`, costUsd: 0.12,
});
const analysed = (sha: string, gate: string | null = 'OK'): SonarPr => ({
  key: '7', commit: { sha }, analysisDate: '2026-03-04T10:30:00+0000', ...(gate === null ? {} : { status: { qualityGateStatus: gate } }),
});

interface Opts {
  entries?: QueueEntry[];
  authors?: string[];
  remote?: string | undefined;
  existingPr?: boolean;
  /** Successive answers of listPullRequests; the last one repeats. */
  lists?: SonarPr[][];
  gate?: string;
  issues?: number;
  timeoutMs?: number;
  followUp?: VerifierDeps['followUp'];
  /** Successive answers of newIssues; the last repeats. */
  issueSeq?: SonarIssue[][];
  /** Successive answers of branchSha; the last repeats. */
  shas?: string[];
}

function setup(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nj-ver-'));
  const config = { ...loadConfig({}), stateDir: join(dir, 'state'), runsDir: join(dir, 'runs'), verifyPollMs: 1000, verifyTimeoutMs: o.timeoutMs ?? 5000 };
  saveQueue(config.stateDir, o.entries ?? [done('k1', 400), done('k2', 300)]);
  const calls: string[] = [];
  const shas = [...(o.shas ?? [SHA])];
  const issueSeq = o.issueSeq === undefined ? undefined : [...o.issueSeq];
  let t = T0;
  const lists = [...(o.lists ?? [[analysed(SHA)]])];
  const git = { verifyOrigin: async () => void calls.push('verifyOrigin'), fetchOrigin: async () => void calls.push('fetch') } as unknown as GitOps;
  const push: PushOps = {
    branchAuthors: async () => o.authors ?? [BOT],
    branchSha: async () => (shas.length > 1 ? (shas.shift() ?? SHA) : (shas[0] ?? SHA)),
    remoteSha: async () => o.remote,
    push: async (b) => void calls.push(`push:${b}`),
  };
  const gh = {
    findOpenPr: async () => (o.existingPr === true ? { number: 7, url: 'u' } : undefined),
    createDraftPr: async (_b: string, title: string, body: string) => {
      calls.push(`create:${title}`);
      calls.push(`body:${body.split('\n').length}`);
      return { number: 7, url: 'https://github.com/rish7mish/joda-time/pull/7' };
    },
    markReady: async (n: number) => void calls.push(`ready:${n}`),
    comment: async (_n: number, body: string) => void calls.push(`comment:${body}`),
  };
  const sonar: SonarPrApi = {
    listPullRequests: async () => {
      calls.push('list');
      return lists.length > 1 ? (lists.shift() ?? []) : (lists[0] ?? []);
    },
    gateStatus: async () => (calls.push('gate'), o.gate ?? 'OK'),
    newIssues: async () => (issueSeq !== undefined ? (issueSeq.length > 1 ? (issueSeq.shift() ?? []) : (issueSeq[0] ?? [])) : Array.from({ length: o.issues ?? 0 }, (_, i) => ({ key: `n${i}`, rule: 'r', component: 'c', message: 'm' }))),
  };
  const runLog = createRunLog(config.runsDir, 'r', () => new Date(t), 'fix');
  const deps: VerifierDeps = { config, runLog, git, push, gh, sonar, sleep: async (ms) => void (t += ms), now: () => t, ...(o.followUp === undefined ? {} : { followUp: o.followUp }) };
  const events = () => readFileSync(runLog.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; detail: Record<string, unknown> });
  return { deps, calls, events, config };
}

describe('verifier: outcomes', () => {
  it('gate OK and no new issues: push, draft PR, ready and verified comment', async () => {
    const s = setup();
    const out = await verifyUnit(s.deps, FILE);
    expect(out).toEqual({ status: 'verified', pr: 7 });
    expect(s.calls).toContain(`push:janitor/org__joda__time__Partial`);
    expect(s.calls).toContain('create:Night Janitor: 2 Sonar fixes in Partial.java');
    expect(s.calls).toContain('ready:7');
    expect(s.calls).toContain(`comment:${VERIFIED_COMMENT}`);
    expect(s.events().map((e) => e.event)).toEqual(expect.arrayContaining(['verify_safety', 'push', 'pr_created', 'sonar_wait', 'gate_result', 'unit_verdict']));
    expect(loadFixerState(s.config.stateDir, nightKey(new Date(T0))).units[FILE]).toMatchObject({ status: 'verified', prNumber: 7, pushedSha: SHA });
  });

  it('gate ERROR keeps the draft and marks needs-you', async () => {
    const s = setup({ gate: 'ERROR', lists: [[analysed(SHA, 'ERROR')]] });
    const out = await verifyUnit(s.deps, FILE);
    expect(out.status).toBe('needs-you');
    expect(out.reason).toContain('ERROR');
    expect(s.calls.some((c) => c.startsWith('ready'))).toBe(false);
    expect(s.calls.some((c) => c.startsWith('comment:Left as draft'))).toBe(true);
  });

  it('new issues keep the draft even when the gate is OK', async () => {
    const s = setup({ issues: 2 });
    const out = await verifyUnit(s.deps, FILE);
    expect(out).toMatchObject({ status: 'needs-you', reason: 'quality gate OK, 2 new issue(s)' });
    expect(s.calls.some((c) => c.startsWith('ready'))).toBe(false);
  });

  it('times out when no analysis ever arrives', async () => {
    const s = setup({ lists: [[]], timeoutMs: 3000 });
    const out = await verifyUnit(s.deps, FILE);
    expect(out.status).toBe('needs-you');
    expect(out.reason).toContain('did not finish');
    expect(s.calls).not.toContain('gate');
    expect(s.calls.filter((c) => c === 'list').length).toBe(4);
  });

  it('a unit without done commits is no-commits and touches nothing', async () => {
    const s = setup({ entries: [{ ...done('k', 1), status: 'refused' }] });
    expect(await verifyUnit(s.deps, FILE)).toMatchObject({ status: 'no-commits' });
    expect(s.calls).toEqual([]);
  });

  it('a verified unit is skipped on re-run', async () => {
    const s = setup();
    await verifyUnit(s.deps, FILE);
    s.calls.length = 0;
    expect(await verifyUnit(s.deps, FILE)).toMatchObject({ status: 'verified' });
    expect(s.calls).toEqual([]);
  });
});

describe('verifier: safety and idempotency', () => {
  it('refuses to push when a commit has another author', async () => {
    const s = setup({ authors: [BOT, 'someone@example.com'] });
    const out = await verifyUnit(s.deps, FILE);
    expect(out.status).toBe('needs-you');
    expect(out.reason).toContain('someone@example.com');
    expect(s.calls.some((c) => c.startsWith('push'))).toBe(false);
    expect(s.calls.some((c) => c.startsWith('create'))).toBe(false);
  });

  it('skips the push when the remote already has the same SHA, and reuses an open PR', async () => {
    const s = setup({ remote: SHA, existingPr: true });
    await verifyUnit(s.deps, FILE);
    expect(s.calls.some((c) => c.startsWith('push'))).toBe(false);
    expect(s.calls.some((c) => c.startsWith('create'))).toBe(false);
    const names = s.events().map((e) => e.event);
    expect(names).toContain('push_skipped');
    expect(names).toContain('pr_reused');
  });
});

describe('stale gate guard', () => {
  it('a reused PR with an old analysis waits for our commit before reading the gate', async () => {
    const s = setup({ remote: SHA, existingPr: true, lists: [[analysed(OLD, 'OK')], [analysed(OLD, 'OK')], [analysed(SHA, 'OK')]] });
    const out = await verifyUnit(s.deps, FILE);
    expect(out.status).toBe('verified');
    const firstGate = s.calls.indexOf('gate');
    expect(s.calls.slice(0, firstGate).filter((c) => c === 'list')).toHaveLength(3);
    const waits = s.events().filter((e) => e.event === 'sonar_wait').map((e) => e.detail['state']);
    expect(waits).toEqual(['stale', 'stale', 'ready']);
  });

  it('an old analysis that never updates times out without reading the gate', async () => {
    const s = setup({ remote: SHA, existingPr: true, lists: [[analysed(OLD)]], timeoutMs: 2000 });
    expect((await verifyUnit(s.deps, FILE)).status).toBe('needs-you');
    expect(s.calls).not.toContain('gate');
  });

  it('pending status is not trusted even for our SHA', () => {
    expect(analysisFreshness(analysed(SHA, null), SHA, T0).kind).toBe('pending');
  });

  it('falls back to analysisDate when the API reports no commit', () => {
    const noSha = (date: string): SonarPr => ({ key: '7', analysisDate: date, status: { qualityGateStatus: 'OK' } });
    expect(analysisFreshness(noSha('2026-03-04T09:00:00+0000'), SHA, T0).kind).toBe('stale');
    expect(analysisFreshness(noSha('2026-03-04T10:00:01+0000'), SHA, T0)).toEqual({ kind: 'ready', evidence: 'analysis-date' });
    expect(analysisFreshness(analysed(SHA), SHA, T0)).toEqual({ kind: 'ready', evidence: 'commit-sha' });
    expect(analysisFreshness(undefined, SHA, T0).kind).toBe('pending');
  });
});

describe('verifier: follow-up on SonarQube feedback', () => {
  const SHA2 = 'c'.repeat(40);
  const SHA3 = 'd'.repeat(40);
  const project = loadConfig({}).sonarProject;
  const issue = (rule: string, line: number, file = FILE): SonarIssue => ({ key: `${rule}-${line}`, rule, component: `${project}:${file}`, line, message: 'm' });
  const names = (s: ReturnType<typeof setup>) => s.events().map((e) => e.event);
  const pushes = (s: ReturnType<typeof setup>) => s.calls.filter((c) => c.startsWith('push:'));

  it('PR #6 case: the S125 remainder at line 299 is fixed in round 1, pushed, re-analysed and the unit is ready', async () => {
    const seen: string[][] = [];
    const s = setup({
      issueSeq: [[issue('java:S125', 299)], []],
      shas: [SHA, SHA2],
      lists: [[analysed(SHA)], [analysed(SHA2)]],
      followUp: async (_f, issues) => (seen.push(issues.map((i) => `${i.rule}@${i.line}`)), { fixed: 1, refused: 0 }),
    });
    expect(await verifyUnit(s.deps, FILE)).toEqual({ status: 'verified', pr: 7 });
    expect(seen).toEqual([['java:S125@299']]);
    expect(pushes(s)).toHaveLength(2);
    expect(s.calls).toContain('ready:7');
    expect(names(s)).toEqual(expect.arrayContaining(['follow_up_start', 'follow_up_round', 'follow_up_result']));
    const result = s.events().find((e) => e.event === 'follow_up_result');
    expect(result?.detail).toMatchObject({ outcome: 'clean', rounds: 1, fixed: 1 });
    // the second analysis had to be of the new commit: two polls of the list, in order
    expect(s.events().filter((e) => e.event === 'sonar_wait').map((e) => e.detail['state'])).toEqual(['ready', 'ready']);
  });

  it('stops after 2 rounds and lists the remaining issues', async () => {
    let calls = 0;
    const s = setup({
      issueSeq: [[issue('java:S125', 299)]],
      shas: [SHA, SHA2, SHA3],
      lists: [[analysed(SHA)], [analysed(SHA2)], [analysed(SHA3)]],
      followUp: async () => (calls++, { fixed: 1, refused: 0 }),
    });
    const out = await verifyUnit(s.deps, FILE);
    expect(calls).toBe(2);
    expect(out.status).toBe('needs-you');
    expect(out.reason).toContain('after 2 follow-up round(s)');
    expect(out.reason).toContain('S125@299');
    expect(s.events().filter((e) => e.event === 'follow_up_round')).toHaveLength(2);
    expect(s.events().find((e) => e.event === 'follow_up_result')?.detail).toMatchObject({ outcome: 'round-limit', rounds: 2 });
    expect(s.calls.some((c) => c.startsWith('ready'))).toBe(false);
  });

  it('an issue whose rule is in no tier (or in another file) is needs-you immediately, no follow-up', async () => {
    for (const bad of [issue('java:S999', 12), issue('java:S125', 5, 'src/main/java/Other.java'), issue('java:S125', 5, 'src/test/java/TestX.java')]) {
      let called = false;
      const s = setup({ issueSeq: [[bad]], followUp: async () => ((called = true), { fixed: 1, refused: 0 }) });
      const out = await verifyUnit(s.deps, FILE);
      expect(called).toBe(false);
      expect(out.status).toBe('needs-you');
      expect(out.reason).toContain(`${bad.rule.replace('java:', '')}@${bad.line}`);
      expect(out.reason).toContain('not fixable');
      expect(names(s)).not.toContain('follow_up_round');
    }
  });

  it('a follow-up that fixes nothing ends as needs-you without pushing again', async () => {
    const s = setup({ issueSeq: [[issue('java:S125', 299)]], followUp: async () => ({ fixed: 0, refused: 1 }) });
    const out = await verifyUnit(s.deps, FILE);
    expect(out.status).toBe('needs-you');
    expect(out.reason).toContain('fixed nothing');
    expect(pushes(s)).toHaveLength(1);
  });

  it('the unit verdict and PR number survive the follow-up state reload', async () => {
    const s = setup({
      issueSeq: [[issue('java:S125', 299)], []],
      shas: [SHA, SHA2],
      lists: [[analysed(SHA)], [analysed(SHA2)]],
      followUp: async () => ({ fixed: 1, refused: 0 }),
    });
    await verifyUnit(s.deps, FILE);
    expect(loadFixerState(s.config.stateDir, nightKey(new Date(T0))).units[FILE]).toMatchObject({ status: 'verified', prNumber: 7, pushedSha: SHA2 });
  });
});

describe('verifier: follow-up routed through the graph', () => {
  const SHA2 = 'c'.repeat(40);
  const project = loadConfig({}).sonarProject;
  const issue = (line: number): SonarIssue => ({ key: `java:S125-${line}`, rule: 'java:S125', component: `${project}:${FILE}`, line, message: 'm' });
  const queued: string[] = [];
  const routing = (s: ReturnType<typeof setup>): VerifierDeps => ({ ...s.deps, followUpRouting: true, queueFollowUp: (_f, issues) => void queued.push(...issues.map((i) => i.key)) });
  /** What the fix step does in a round: one more done entry for the unit, and the follow-up state marked as fixed. */
  const fixRound = (s: ReturnType<typeof setup>, fixes: number): void => {
    const q = loadQueue(s.config.stateDir);
    for (let i = 0; i < fixes; i++) q.push({ ...done(`f${q.length}`, 500 + i) });
    saveQueue(s.config.stateDir, q);
    const state = loadFixerState(s.config.stateDir, nightKey(new Date(T0)));
    (state.units[FILE]?.followUp as { fixRan?: boolean }).fixRan = true;
    saveFixerState(s.config.stateDir, state);
  };

  it('returns a follow-up request, then verifies after the fix step ran', async () => {
    const s = setup({ issueSeq: [[issue(299)], []], shas: [SHA, SHA2], lists: [[analysed(SHA)], [analysed(SHA2)]] });
    const deps = routing(s);
    const first = await verifyUnitStep(deps, FILE);
    expect(first).toEqual({ status: 'follow-up', round: 1, issues: ['S125@299'], pr: 7 });
    expect(queued).toContain('java:S125-299');
    const mid = loadFixerState(s.config.stateDir, nightKey(new Date(T0))).units[FILE];
    expect(mid?.followUp).toMatchObject({ round: 1, fixed: 0 });
    expect(mid?.status).toBeUndefined(); // not settled yet
    fixRound(s, 1);
    expect(await verifyUnitStep(deps, FILE)).toEqual({ status: 'verified', pr: 7 });
    expect(s.calls.filter((c) => c.startsWith('push:'))).toHaveLength(2);
    expect(s.events().find((e) => e.event === 'follow_up_result')?.detail).toMatchObject({ outcome: 'clean', rounds: 1, fixed: 1 });
    expect(loadFixerState(s.config.stateDir, nightKey(new Date(T0))).units[FILE]?.followUp).toBeUndefined();
  });

  it('needs-you after round 2 when issues are left, and when a round fixed nothing', async () => {
    const s = setup({ issueSeq: [[issue(299)]], shas: [SHA, SHA2, 'd'.repeat(40)], lists: [[analysed(SHA)], [analysed(SHA2)], [analysed('d'.repeat(40))]] });
    const deps = routing(s);
    expect((await verifyUnitStep(deps, FILE)).status).toBe('follow-up');
    fixRound(s, 1);
    expect(await verifyUnitStep(deps, FILE)).toMatchObject({ status: 'follow-up', round: 2 });
    fixRound(s, 1);
    const last = await verifyUnitStep(deps, FILE);
    expect(last.status).toBe('needs-you');
    expect((last as { reason: string }).reason).toContain('after 2 follow-up round(s)');

    const t = setup({ issueSeq: [[issue(299)]] });
    const nofix = routing(t);
    await verifyUnitStep(nofix, FILE);
    fixRound(t, 0);
    const out = await verifyUnitStep(nofix, FILE);
    expect(out.status).toBe('needs-you');
    expect((out as { reason: string }).reason).toContain('fixed nothing');
    expect(t.calls.filter((c) => c.startsWith('push:'))).toHaveLength(1);
  });

  it('a verify step that runs again before the fix judges the same round, not the next one', async () => {
    const s = setup({ issueSeq: [[issue(299)]], shas: [SHA, SHA2], lists: [[analysed(SHA)]] });
    const deps = routing(s);
    await verifyUnitStep(deps, FILE);
    const again = await verifyUnitStep(deps, FILE); // fix never ran in between
    expect(again).toMatchObject({ status: 'follow-up', round: 1 });
  });
});

describe('verifier: verified units with new commits', () => {
  const SHA2 = 'c'.repeat(40);

  it('a verified unit with a new local commit is pushed, its open PR reused, and judged on exactly that SHA', async () => {
    const s = setup({ existingPr: true, shas: [SHA, SHA2], lists: [[analysed(SHA)], [analysed(SHA2)]] });
    expect(await verifyUnit(s.deps, FILE)).toMatchObject({ status: 'verified', pr: 7 });
    expect(s.calls.filter((c) => c.startsWith('push:'))).toHaveLength(1);
    s.calls.length = 0;
    expect(await verifyUnit(s.deps, FILE)).toMatchObject({ status: 'verified', pr: 7 });
    expect(s.calls.filter((c) => c.startsWith('push:'))).toHaveLength(1); // the new commit
    expect(s.calls.some((c) => c.startsWith('create'))).toBe(false); // PR reused
    expect(s.calls).toContain('gate');
    expect(s.events().map((e) => e.event)).toContain('verified_unit_new_commits');
    expect(loadFixerState(s.config.stateDir, nightKey(new Date(T0))).units[FILE]).toMatchObject({ pushedSha: SHA2, status: 'verified' });
  });

  it('a new commit is not trusted until Sonar analysed it: stale analysis keeps waiting', async () => {
    const s = setup({ existingPr: true, shas: [SHA, SHA2], lists: [[analysed(SHA)], [analysed(SHA)], [analysed(SHA2)]] });
    await verifyUnit(s.deps, FILE);
    await verifyUnit(s.deps, FILE);
    expect(s.events().filter((e) => e.event === 'sonar_wait').map((e) => e.detail['state'])).toEqual(['ready', 'stale', 'ready']);
  });

  it('a verified unit with no new commits makes no push, fetch, gh or Sonar call', async () => {
    const s = setup();
    await verifyUnit(s.deps, FILE);
    s.calls.length = 0;
    expect(await verifyUnit(s.deps, FILE)).toMatchObject({ status: 'verified' });
    expect(s.calls).toEqual([]);
  });
});

describe('verifier: comment dedupe', () => {
  const draftComments = (calls: string[]) => calls.filter((c) => c.startsWith('comment:Left as draft'));

  it('re-running with the same verdict posts no second comment', async () => {
    const s = setup({ gate: 'ERROR', lists: [[analysed(SHA, 'ERROR')]] });
    await verifyUnit(s.deps, FILE);
    await verifyUnit(s.deps, FILE);
    expect(draftComments(s.calls)).toHaveLength(1);
    expect(s.events().map((e) => e.event)).toContain('comment_skipped');
    expect(loadFixerState(s.config.stateDir, nightKey(new Date(T0))).units[FILE]?.lastVerdict).toBe('Left as draft: quality gate ERROR, 0 new issue(s).');
  });

  it('a changed verdict is commented again', async () => {
    const opts: Opts = { gate: 'ERROR', lists: [[analysed(SHA, 'ERROR')]] };
    const s = setup(opts);
    await verifyUnit(s.deps, FILE);
    opts.issues = 2;
    await verifyUnit(s.deps, FILE);
    expect(draftComments(s.calls)).toEqual([
      'comment:Left as draft: quality gate ERROR, 0 new issue(s).',
      'comment:Left as draft: quality gate ERROR, 2 new issue(s).',
    ]);
  });

  it('draft verdict followed by verified comments with the verified text', async () => {
    const opts: Opts = { gate: 'ERROR', lists: [[analysed(SHA, 'ERROR')]] };
    const s = setup(opts);
    await verifyUnit(s.deps, FILE);
    opts.gate = 'OK';
    await verifyUnit(s.deps, FILE);
    expect(s.calls).toContain(`comment:${VERIFIED_COMMENT}`);
  });
});

describe('github, title, body, mvn', () => {
  it('every gh command carries --repo rish7mish/joda-time and nothing merges', async () => {
    const seen: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      seen.push([cmd, ...args]);
      const out = args[1] === 'list' ? '[]' : 'https://github.com/rish7mish/joda-time/pull/9\n';
      return { exitCode: 0, stdout: out, stderr: '', timedOut: false };
    };
    const gh = createGh(exec, '.', {});
    await gh.findOpenPr('b');
    expect(await gh.createDraftPr('b', 't', 'body')).toEqual({ number: 9, url: 'https://github.com/rish7mish/joda-time/pull/9' });
    await gh.markReady(9);
    await gh.comment(9, 'c');
    expect(seen).toHaveLength(4);
    for (const call of seen) {
      expect(call[0]).toBe('gh');
      expect(call[call.indexOf('--repo') + 1]).toBe('rish7mish/joda-time');
      expect(call).not.toContain('merge');
    }
    expect(seen[1]).toContain('--draft');
    expect(() => createGh(exec, '.', {}, 'JodaOrg/joda-time')).toThrow(/Refusing/);
  });

  it('title and body', () => {
    expect(prTitle(FILE, 1)).toBe('Night Janitor: 1 Sonar fix in Partial.java');
    const body = buildPrBody([done('k1', 400)]);
    expect(body).toContain('| Issue | Rule | Line | Commit | Test result | Cost |');
    expect(body).toContain('| k1 | java:S1905 | 400 | k1000000 | mvn test passed | $0.12 |');
  });

  it('cost column shows a dash when the cost is unknown, and $0.00 only for a real zero', () => {
    const row = (costUsd: number | undefined) => buildPrBody([{ ...done('k1', 400), costUsd }]).split('\n')[2];
    expect(row(undefined)).toBe('| k1 | java:S1905 | 400 | k1000000 | mvn test passed | \u2013 |');
    expect(row(0)).toContain('| $0.00 |');
    expect(row(0.5)).toContain('| $0.50 |');
  });

  it('mvn uses a constant command and never a shell option', () => {
    const cmd = 'C:\\Windows\\System32\\cmd.exe';
    expect(mvnTestCommand('C:\\m\\bin\\mvn.cmd', cmd, 'win32')).toEqual({ command: cmd, args: ['/d', '/s', '/c', '""C:\\m\\bin\\mvn.cmd" -o -q -B test"'] });
    expect(mvnTestCommand('/opt/mvn/bin/mvn', undefined, 'linux')).toEqual({ command: '/opt/mvn/bin/mvn', args: ['-o', '-q', '-B', 'test'] });
    // the preflight is online: no -o, no -q
    expect(mvnTestCommand('/opt/mvn/bin/mvn', undefined, 'linux', false).args).toEqual(['-B', 'test']);
    expect(mvnTestCommand('C:\\m\\bin\\mvn.cmd', cmd, 'win32', false).args[3]).toBe('""C:\\m\\bin\\mvn.cmd" -B test"');
    expect(() => mvnTestCommand('C:\\m&calc\\mvn.cmd', cmd, 'win32')).toThrow(/interpret/);
    expect(() => mvnTestCommand('C:\\m\\mvn.cmd', undefined, 'win32')).toThrow(/cmd.exe/);
  });

  it('queue keeps costUsd of done entries', () => {
    const s = setup();
    expect(loadQueue(s.config.stateDir)[0]?.costUsd).toBe(0.12);
  });
});
