import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitMessage, runFixer } from '../src/agents/fixer.js';
import type { FixerDeps, FixerOptions } from '../src/agents/fixer.js';
import type { ChangedLine } from '../src/agents/diffguard.js';
import { loadQueue, saveQueue, updateEntry } from '../src/agents/scout.js';
import type { QueueEntry } from '../src/agents/scout.js';
import { loadConfig } from '../src/config.js';
import { loadFixerState, nightKey } from '../src/lib/fixerstate.js';
import { unitKey, unitSlug } from '../src/lib/git.js';
import type { GitOps } from '../src/lib/git.js';
import type { ExecResult } from '../src/lib/proc.js';
import { createRunLog } from '../src/lib/runlog.js';
import type { TirionResult } from '../src/lib/tirion.js';

const FILE = 'src/main/java/org/joda/time/Partial.java';
const OTHER = 'src/main/java/org/joda/time/Period.java';
const TFILE = 'src/test/java/org/joda/time/TestPartial.java';
const MARKER = 'SECRET_SNIPPET_MARKER';

class FakeGit implements GitOps {
  baseRef = 'origin/main';
  files: string[] = [];
  lines: ChangedLine[] = [];
  headSha = 'base';
  message = '';
  calls: string[] = [];
  commits: string[] = [];
  async verifyOrigin() {
    this.calls.push('verifyOrigin');
  }
  async fetchOrigin() {
    this.calls.push('fetch');
  }
  async ensureWorktree(spec?: { path: string; branch: string }) {
    this.calls.push('ensure');
    if (spec !== undefined) this.calls.push(`branch:${spec.branch}`);
  }
  async head() {
    return this.headSha;
  }
  orphans = new Set<string>();
  async isAncestor(_wt: string, sha: string) {
    return !this.orphans.has(sha);
  }
  async headMessage() {
    return this.message;
  }
  async resetTo(_wt: string, ref: string) {
    this.calls.push(`reset:${ref}`);
    this.headSha = ref;
    this.files = [];
    this.lines = [];
  }
  async revert() {
    this.calls.push('revert');
    this.files = [];
    this.lines = [];
  }
  async changedFiles() {
    return this.files;
  }
  async diffLines() {
    return this.lines;
  }
  async commit(_wt: string, _file: string, message: string) {
    this.commits.push(message);
    this.headSha = `sha${this.commits.length}`;
    this.files = [];
    this.lines = [];
    return this.headSha;
  }
}

const ok: ExecResult = { exitCode: 0, stdout: '', stderr: '', timedOut: false };
const entry = (key: string, file: string, line: number, status: QueueEntry['status'] = 'pending'): QueueEntry => ({
  key,
  rule: 'java:S1905',
  file,
  line,
  message: 'Remove this cast',
  status,
  recheckBeforeFix: true,
});

interface Harness {
  deps: FixerDeps;
  git: FakeGit;
  prompts: string[];
  /** Model passed to Tirion on each call. */
  models: (string | undefined)[];
  dir: string;
  verifyCalls: () => number;
  countCalls: () => number;
  run: (opts?: FixerOptions) => ReturnType<typeof runFixer>;
  logText: () => string;
  queue: () => QueueEntry[];
}

interface Script {
  entries: QueueEntry[];
  /** One edit per Tirion call; may also set stdout. */
  edits?: ((git: FakeGit) => string | void)[];
  verifies?: ExecResult[];
  /** Successive answers of testCount (undefined = no report); 100 once the list is used up. */
  counts?: (number | undefined)[];
  /** Tirion prints no `$` amount. */
  noCost?: boolean;
  config?: Record<string, unknown>;
  prepare?: (git: FakeGit, dir: string) => void;
}

function harness(script: Script): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'nj-fix-'));
  const base = loadConfig({ TARGET_REPO_PATH: 'repo' });
  const config = {
    ...base,
    stateDir: join(dir, 'state'),
    runsDir: join(dir, 'runs'),
    worktreesDir: join(dir, 'wt'),
    stopFile: join(dir, 'STOP'),
    ...script.config,
  };
  saveQueue(config.stateDir, script.entries);
  for (const e of script.entries) {
    const file = e.file;
    const path = join(resolve(config.worktreesDir, unitSlug(unitKey(file, e.rule))), file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Array.from({ length: 600 }, (_, i) => `line ${i + 1} ${MARKER}`).join('\n'));
  }
  const git = new FakeGit();
  script.prepare?.(git, dir);
  const prompts: string[] = [];
  const models: (string | undefined)[] = [];
  const edits = [...(script.edits ?? [])];
  const verifies = [...(script.verifies ?? [])];
  let verifyCount = 0;
  let countCount = 0;
  const counts = [...(script.counts ?? [])];
  const runLog = createRunLog(config.runsDir, 'run-test', () => new Date('2026-03-04T10:00:00Z'), 'fix');
  const deps: FixerDeps = {
    config,
    runLog,
    git,
    now: () => new Date('2026-03-04T20:00:00Z'),
    minVerifyMs: 0,
    tirion: async (_wt, prompt, opts): Promise<TirionResult> => {
      prompts.push(prompt);
      models.push(opts?.model);
      const stdout = edits.shift()?.(git) ?? 'ok';
      return { exitCode: 0, stdout: script.noCost === true ? stdout : `${stdout}\n$0.10`, stderr: '', timedOut: false, durationMs: 5 };
    },
    verify: async () => {
      verifyCount++;
      return verifies.shift() ?? ok;
    },
    testCount: async () => {
      countCount++;
      return counts.length === 0 ? 100 : counts.shift();
    },
  };
  return {
    deps,
    git,
    prompts,
    models,
    dir,
    verifyCalls: () => verifyCount,
    countCalls: () => countCount,
    run: (opts) => runFixer(deps, opts),
    logText: () => readFileSync(runLog.path, 'utf8'),
    queue: () => loadQueue(config.stateDir),
  };
}

/** A small valid change at `line` in `file`. */
const edit =
  (file: string, line: number) =>
  (git: FakeGit): void => {
    git.files = [file];
    git.lines = [
      { kind: 'removed', oldLine: line, text: 'a' },
      { kind: 'added', oldLine: line, text: 'b' },
    ];
  };

/** A change at `line` whose removed/added text is given. */
const editText =
  (file: string, line: number, removed: string, added: string) =>
  (git: FakeGit): void => {
    git.files = [file];
    git.lines = [
      { kind: 'removed', oldLine: line, text: removed },
      { kind: 'added', oldLine: line, text: added },
    ];
  };

const failTest: ExecResult = { exitCode: 1, stdout: 'FAILED testFoo', stderr: '', timedOut: false };
const statusOf = (h: Harness, key: string) => h.queue().find((e) => e.key === key)?.status;

describe('fixer: happy path', () => {
  it('fixes bottom-up, commits each issue, records state and cost', async () => {
    const h = harness({
      entries: [entry('k412', FILE, 412), entry('k386', FILE, 386)],
      edits: [edit(FILE, 412), edit(FILE, 386)],
    });
    const s = await h.run();
    expect(s).toMatchObject({ done: 2, refused: 0, alreadyResolved: 0 });
    expect(h.git.commits).toEqual([
      'fix(sonar): java:S1905 src/main/java/org/joda/time/Partial.java:412 [k412]',
      'fix(sonar): java:S1905 src/main/java/org/joda/time/Partial.java:386 [k386]',
    ]);
    expect(h.queue().map((e) => [e.key, e.status, e.commit])).toEqual([
      ['k412', 'done', 'sha1'],
      ['k386', 'done', 'sha2'],
    ]);
    const state = loadFixerState(join(h.dir, 'state'), nightKey(new Date('2026-03-04T20:00:00Z')));
    expect(state.units[FILE]?.lastCommit).toBe('sha2');
    expect(state.costUsd).toBeCloseTo(0.2);
    expect(h.git.calls.slice(0, 2)).toEqual(['verifyOrigin', 'fetch']);
  });

  it('commitMessage format', () => {
    expect(commitMessage(entry('K', 'f.java', 7))).toBe('fix(sonar): java:S1905 f.java:7 [K]');
  });

  it('prompt carries the snippet, the log never does', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412)] });
    await h.run();
    expect(h.prompts[0]).toContain(MARKER);
    expect(h.prompts[0]).toContain('409:');
    expect(h.prompts[0]).toContain('415:');
    expect(h.logText()).not.toContain(MARKER);
  });
});

describe('fixer: outcomes', () => {
  it('empty diff -> already-resolved, no mvn', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [() => undefined] });
    const s = await h.run();
    expect(s.alreadyResolved).toBe(1);
    expect(statusOf(h, 'k')).toBe('already-resolved');
    expect(h.verifyCalls()).toBe(0);
    expect(h.git.commits).toEqual([]);
  });

  it('NOT_PRESENT with an empty diff -> already-resolved', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [() => 'NOT_PRESENT'] });
    await h.run();
    expect(h.queue()[0]).toMatchObject({ status: 'already-resolved', reason: 'NOT_PRESENT' });
  });

  it('NOT_PRESENT with a non-empty diff is a contradiction -> revert + refused', async () => {
    const h = harness({
      entries: [entry('k', FILE, 412)],
      edits: [
        (git) => {
          edit(FILE, 412)(git);
          return 'NOT_PRESENT';
        },
      ],
    });
    await h.run();
    expect(h.queue()[0]?.status).toBe('refused');
    expect(h.queue()[0]?.reason).toContain('NOT_PRESENT');
    expect(h.git.calls).toContain('revert');
    expect(h.verifyCalls()).toBe(0);
  });

  it('diff guard rejection -> revert + refused with the reason', async () => {
    const h = harness({
      entries: [entry('k', FILE, 412)],
      edits: [
        (git) => {
          edit(FILE, 412)(git);
          git.files = [FILE, OTHER];
        },
      ],
    });
    await h.run();
    expect(h.queue()[0]?.status).toBe('refused');
    expect(h.queue()[0]?.reason).toContain('other than the target');
    expect(h.git.calls).toContain('revert');
    expect(h.verifyCalls()).toBe(0);
  });

  it('tests fail once -> retry with the failing output, then commit', async () => {
    const h = harness({
      entries: [entry('k', FILE, 412)],
      edits: [edit(FILE, 412), edit(FILE, 412)],
      verifies: [failTest, ok],
    });
    const s = await h.run();
    expect(s.done).toBe(1);
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[0]).not.toContain('FAILED testFoo');
    expect(h.prompts[1]).toContain('FAILED testFoo');
    expect(h.git.calls).toContain('revert');
  });

  it('tests fail twice -> revert + refused', async () => {
    const h = harness({
      entries: [entry('k', FILE, 412)],
      edits: [edit(FILE, 412), edit(FILE, 412)],
      verifies: [failTest, failTest],
    });
    const s = await h.run();
    expect(s.refused).toBe(1);
    expect(h.prompts).toHaveLength(2);
    expect(h.queue()[0]).toMatchObject({ status: 'refused', reason: 'tests failed after retry' });
    expect(h.git.commits).toEqual([]);
  });
});

describe('fixer: skipping and limits', () => {
  it('skips done, refused and already-resolved entries', async () => {
    const h = harness({
      entries: [entry('d', FILE, 500, 'done'), entry('r', FILE, 450, 'refused'), entry('a', FILE, 430, 'already-resolved'), entry('p', FILE, 412)],
      edits: [edit(FILE, 412)],
    });
    await h.run();
    expect(h.prompts).toHaveLength(1);
    expect(h.git.commits).toHaveLength(1);
  });

  it('STOP file stops before any Tirion call', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412)] });
    writeFileSync(h.deps.config.stopFile, '');
    const s = await h.run();
    expect(s.stoppedBy).toBe('stop-file');
    expect(h.prompts).toHaveLength(0);
    expect(h.logText()).toContain('"reason":"stop-file"');
  });

  it('STOP file created between issues stops cleanly', async () => {
    const h = harness({
      entries: [entry('a', FILE, 412), entry('b', FILE, 386)],
      edits: [
        (git) => {
          edit(FILE, 412)(git);
          writeFileSync(join(h.dir, 'STOP'), '');
        },
        edit(FILE, 386),
      ],
    });
    const s = await h.run();
    expect(s).toMatchObject({ done: 1, stoppedBy: 'stop-file' });
    expect(statusOf(h, 'b')).toBe('pending');
  });

  it('stops when maxCostUsd is reached', async () => {
    const h = harness({
      entries: [entry('a', FILE, 412), entry('b', FILE, 386), entry('c', FILE, 300)],
      edits: [edit(FILE, 412), edit(FILE, 386), edit(FILE, 300)],
      config: { maxCostUsd: 0.15 },
    });
    const s = await h.run();
    expect(s).toMatchObject({ done: 2, stoppedBy: 'max-cost' });
    expect(statusOf(h, 'c')).toBe('pending');
  });

  it('maxPrsPerNight counts units', async () => {
    const h = harness({
      entries: [entry('a', FILE, 412), entry('b', OTHER, 300)],
      edits: [edit(FILE, 412), edit(OTHER, 300)],
      config: { maxPrsPerNight: 1 },
    });
    const s = await h.run();
    expect(s).toMatchObject({ done: 1, stoppedBy: 'max-prs' });
    expect(statusOf(h, 'b')).toBe('pending');
  });

  it('--limit caps issues attempted', async () => {
    const h = harness({
      entries: [entry('a', FILE, 412), entry('b', FILE, 386)],
      edits: [edit(FILE, 412), edit(FILE, 386)],
    });
    const s = await h.run({ limit: 1 });
    expect(s).toMatchObject({ done: 1, stoppedBy: 'limit' });
  });

  it('--file selects one unit', async () => {
    const h = harness({
      entries: [entry('a', FILE, 412), entry('b', OTHER, 300)],
      edits: [edit(OTHER, 300)],
    });
    await h.run({ file: OTHER });
    expect(statusOf(h, 'a')).toBe('pending');
    expect(statusOf(h, 'b')).toBe('done');
  });
});

describe('fixer: resume and idempotency', () => {
  it('a fresh unit resets to the base ref', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412)] });
    await h.run();
    expect(h.git.calls).toContain('reset:origin/main');
  });

  it('resume resets a dirty worktree to the last recorded commit', async () => {
    const h = harness({
      entries: [entry('a', FILE, 412, 'done'), entry('b', FILE, 386)],
      edits: [edit(FILE, 386)],
      prepare: (git, dir) => {
        git.headSha = 'c0';
        writeFileSync(join(dir, 'unused'), '');
      },
    });
    // record c0 as the unit's last commit, as a previous run would have
    const stateDir = join(h.dir, 'state');
    const night = nightKey(new Date('2026-03-04T20:00:00Z'));
    writeFileSync(
      join(stateDir, 'fixer.json'),
      JSON.stringify({ night, costUsd: 0.1, startedUnits: [FILE], units: { [FILE]: { branch: 'janitor/x', lastCommit: 'c0' } } }),
    );
    const s = await h.run();
    expect(h.git.calls).toContain('reset:c0');
    expect(s.done).toBe(1);
    expect(h.queue().find((e) => e.key === 'b')?.status).toBe('done');
  });

  it('state_mismatch: an orphaned lastCommit restarts the unit from origin/main', async () => {
    const h = harness({
      entries: [entry('a', FILE, 412, 'done'), entry('b', FILE, 386)],
      edits: [edit(FILE, 412), edit(FILE, 386)],
      prepare: (git) => {
        git.orphans.add('orphan1');
      },
    });
    updateEntry(h.deps.config.stateDir, 'a', { status: 'done', commit: 'orphan1' });
    writeFileSync(
      join(h.dir, 'state', 'fixer.json'),
      JSON.stringify({ night: nightKey(new Date('2026-03-04T20:00:00Z')), costUsd: 0, startedUnits: [FILE], units: { [FILE]: { branch: 'b', lastCommit: 'orphan1' } } }),
    );
    const s = await h.run();
    expect(h.git.calls).not.toContain('reset:orphan1');
    expect(h.git.calls).toContain('reset:origin/main');
    expect(h.logText()).toContain('"event":"state_mismatch"');
    expect(s.done).toBe(2);
    expect(h.queue().find((e) => e.key === 'a')?.commit).not.toBe('orphan1');
  });

  it('adopts a commit made just before a crash instead of redoing it', async () => {
    const h = harness({
      entries: [entry('a', FILE, 412), entry('b', FILE, 386)],
      edits: [edit(FILE, 386)],
      prepare: (git) => {
        git.headSha = 'c1';
        git.message = 'fix(sonar): java:S1905 f:412 [a]';
      },
    });
    const s = await h.run();
    expect(h.queue().find((e) => e.key === 'a')).toMatchObject({ status: 'done', commit: 'c1' });
    expect(h.git.calls).toContain('reset:c1');
    expect(h.prompts).toHaveLength(1);
    expect(s.done).toBe(2);
  });

  it('running twice does no extra work', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412)] });
    await h.run();
    const second = await h.run();
    expect(second.done).toBe(0);
    expect(h.prompts).toHaveLength(1);
    expect(existsSync(h.deps.config.stopFile)).toBe(false);
  });

  it('cost resets on a new night', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nj-night-'));
    writeFileSync(join(dir, 'fixer.json'), JSON.stringify({ night: '2026-03-03', costUsd: 9, startedUnits: ['x'], units: {} }));
    const s = loadFixerState(dir, '2026-03-04');
    expect(s).toMatchObject({ costUsd: 0, startedUnits: [] });
  });
});

const tentry = (key: string, line: number): QueueEntry => ({ ...entry(key, TFILE, line), rule: 'java:S1130' });

describe('fixer: test files', () => {
  it('a clean change with an identical test count commits; baseline runs mvn once first', async () => {
    const h = harness({ entries: [tentry('t', 412)], edits: [editText(TFILE, 412, 'import java.io.IOException;', '')] });
    const s = await h.run();
    expect(s.done).toBe(1);
    expect(h.verifyCalls()).toBe(2);
    expect(h.countCalls()).toBe(2);
    expect(h.logText()).toContain('"event":"test_baseline"');
  });

  it('rejects a change touching an assertion line: revert + refused with the reason, no fix-run of mvn', async () => {
    const h = harness({ entries: [tentry('t', 412)], edits: [editText(TFILE, 412, '    assertEquals(1, x);', '')] });
    const s = await h.run();
    expect(s.refused).toBe(1);
    expect(h.queue()[0]?.status).toBe('refused');
    expect(h.queue()[0]?.reason).toContain('"assert"');
    expect(h.git.calls).toContain('revert');
    expect(h.git.commits).toEqual([]);
    expect(h.verifyCalls()).toBe(1); // the baseline only
    expect(h.logText()).toContain('"event":"diff_guard"');
  });

  it('the same change in a main file is not subject to the assertion rule', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [editText(FILE, 412, '    assertEquals(1, x);', '')] });
    expect((await h.run()).done).toBe(1);
    expect(h.countCalls()).toBe(0);
  });

  it('fewer tests after the fix -> revert + refused "test count dropped"', async () => {
    const h = harness({
      entries: [tentry('t', 412)],
      edits: [editText(TFILE, 412, 'import x;', '')],
      counts: [100, 99],
    });
    const s = await h.run();
    expect(s.refused).toBe(1);
    expect(h.queue()[0]?.reason).toContain('test count dropped');
    expect(h.git.calls).toContain('revert');
    expect(h.git.commits).toEqual([]);
  });

  it('a different count (more tests) is refused too', async () => {
    const h = harness({ entries: [tentry('t', 412)], edits: [editText(TFILE, 412, 'import x;', '')], counts: [100, 101] });
    await h.run();
    expect(h.queue()[0]?.reason).toContain('test count changed');
  });

  it('the baseline is taken once per unit and every later fix is compared with it', async () => {
    const h = harness({
      entries: [tentry('a', 412), tentry('b', 386)],
      edits: [editText(TFILE, 412, 'import x;', ''), editText(TFILE, 386, 'import y;', '')],
      counts: [100, 100, 98],
    });
    const s = await h.run();
    expect(s).toMatchObject({ done: 1, refused: 1 });
    expect(h.queue().find((e) => e.key === 'b')?.reason).toContain('test count dropped');
    expect(h.verifyCalls()).toBe(3);
  });

  it('no baseline (mvn red before any fix) leaves the issues pending and calls Tirion never', async () => {
    const h = harness({ entries: [tentry('t', 412)], edits: [editText(TFILE, 412, 'import x;', '')], verifies: [failTest] });
    const s = await h.run();
    expect(s).toMatchObject({ done: 0, refused: 0, skipped: 1 });
    expect(h.prompts).toHaveLength(0);
    expect(statusOf(h, 't')).toBe('pending');
    expect(h.logText()).toContain('"event":"unit_skipped"');
  });

  it('no surefire report after a green fix -> refused, not committed', async () => {
    const h = harness({ entries: [tentry('t', 412)], edits: [editText(TFILE, 412, 'import x;', '')], counts: [100, undefined] });
    await h.run();
    expect(h.queue()[0]?.reason).toBe('test count unavailable');
    expect(h.git.commits).toEqual([]);
  });
});

describe('fixer: model per attempt', () => {
  const modelsOf = (logText: string) =>
    logText
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; detail: Record<string, unknown> })
      .filter((e) => e.event === 'tirion')
      .map((e) => e.detail['model']);

  it('first attempt uses the main model, the retry after a failed mvn test uses the retry model, both are logged', async () => {
    const h = harness({
      entries: [entry('k', FILE, 412)],
      edits: [edit(FILE, 412), edit(FILE, 412)],
      verifies: [failTest, ok],
      config: { tirionModel: 'haiku', tirionRetryModel: 'sonnet' },
    });
    expect((await h.run()).done).toBe(1);
    expect(h.models).toEqual(['haiku', 'sonnet']);
    expect(modelsOf(h.logText())).toEqual(['haiku', 'sonnet']);
  });

  it('the retry model defaults to the main model', async () => {
    const cfg = loadConfig({ FIXER_TIRION_MODEL: 'haiku' });
    expect(cfg.tirionRetryModel).toBe('haiku');
    const h = harness({
      entries: [entry('k', FILE, 412)],
      edits: [edit(FILE, 412), edit(FILE, 412)],
      verifies: [failTest, ok],
      config: { tirionModel: cfg.tirionModel, tirionRetryModel: cfg.tirionRetryModel },
    });
    await h.run();
    expect(h.models).toEqual(['haiku', 'haiku']);
  });

  it('logs the provider profile only when one is configured', async () => {
    const none = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412)] });
    await none.run();
    expect(none.logText()).not.toContain('"profile"');
    const set = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412)], config: { tirionProviderProfile: 'night-key' } });
    await set.run();
    expect(set.logText()).toContain('"profile":"night-key"');
  });
});

describe('fixer: verify infrastructure errors', () => {
  const instantFail: ExecResult = { exitCode: 1, stdout: 'out', stderr: 'mvn.cmd is not recognized', timedOut: false };
  const realMvn = (h: Harness) => ((h.deps as { minVerifyMs?: number }).minVerifyMs = 3000);

  it('a verify failing in under 3s is an infra error: no retry, issue stays pending, output tail is logged', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412), edit(FILE, 412)], verifies: [instantFail] });
    realMvn(h);
    const s = await h.run();
    expect(h.prompts).toHaveLength(1);
    expect(statusOf(h, 'k')).toBe('pending');
    expect(s).toMatchObject({ refused: 0, skipped: 1 });
    expect(h.git.calls).toContain('revert');
    expect(h.logText()).toContain('mvn.cmd is not recognized');
    expect(h.logText()).toContain('"event":"verify_infra_error"');
  });

  it('a failure with no surefire reports is an infra error even when slow enough', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412)], verifies: [failTest], counts: [undefined] });
    await h.run();
    expect(h.prompts).toHaveLength(1);
    expect(statusOf(h, 'k')).toBe('pending');
  });

  it('a real test failure (reports exist) is still retried and refused as before', async () => {
    const h = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412), edit(FILE, 412)], verifies: [failTest, failTest] });
    await h.run();
    expect(h.prompts).toHaveLength(2);
    expect(statusOf(h, 'k')).toBe('refused');
  });

  it('three consecutive infra errors stop the night with infra_error; the streak persists in fixer.json', async () => {
    const h = harness({
      entries: [entry('a', FILE, 500), entry('b', FILE, 400), entry('c', FILE, 300), entry('d', FILE, 200)],
      edits: [edit(FILE, 500), edit(FILE, 400), edit(FILE, 300), edit(FILE, 200)],
      verifies: [instantFail, instantFail, instantFail],
    });
    realMvn(h);
    const s = await h.run();
    expect(s.stoppedBy).toBe('infra_error');
    expect(h.prompts).toHaveLength(3);
    expect(statusOf(h, 'd')).toBe('pending');
    expect(loadFixerState(join(h.dir, 'state'), nightKey(new Date('2026-03-04T20:00:00Z'))).infraStreak).toBe(3);
    expect((await h.run()).stoppedBy).toBe('infra_error'); // a second call is stopped immediately
    expect(h.prompts).toHaveLength(3);
  });

  it('a good verify resets the streak', async () => {
    const h = harness({
      entries: [entry('a', FILE, 500), entry('b', FILE, 400), entry('c', FILE, 300)],
      edits: [edit(FILE, 500), edit(FILE, 400), edit(FILE, 300)],
      verifies: [instantFail, ok, instantFail],
    });
    realMvn(h);
    const s = await h.run();
    expect(s.stoppedBy).toBeUndefined();
    expect(loadFixerState(join(h.dir, 'state'), nightKey(new Date('2026-03-04T20:00:00Z'))).infraStreak).toBe(1);
  });
});

describe('fixer: reserve phase (document empty blocks)', () => {
  const reserve = (key: string, file: string, line: number): QueueEntry => ({ ...entry(key, file, line), rule: 'java:S1186' });
  const comment = (file: string, line: number) => (git: FakeGit): void => {
    git.files = [file];
    git.lines = [{ kind: 'added', oldLine: line, text: '    // intentionally empty: nothing to clean up' }];
  };

  it('prompts for a comment and commits a comment-only diff', async () => {
    const h = harness({ entries: [reserve('r', FILE, 412)], edits: [comment(FILE, 412)] });
    expect((await h.run()).done).toBe(1);
    expect(h.prompts[0]).toContain('intentionally empty');
  });

  it('rejects a changed or code line: revert + refused, mvn never runs', async () => {
    const h = harness({ entries: [reserve('r', FILE, 412)], edits: [editText(FILE, 412, 'void f() {}', 'void f() { // x }')] });
    const s = await h.run();
    expect(s.refused).toBe(1);
    expect(h.queue()[0]?.reason).toContain('only added comment lines');
    expect(h.git.calls).toContain('revert');
    expect(h.verifyCalls()).toBe(0);
  });

  it('a reserve unit has its own key, branch and state, separate from the same file\'s main unit', async () => {
    const h = harness({ entries: [entry('m', FILE, 500), reserve('r', FILE, 412)], edits: [edit(FILE, 500), comment(FILE, 412)] });
    for (const key of [FILE, `reserve:${FILE}`]) await h.run({ file: key });
    expect(h.git.calls).toContain('branch:janitor/org__joda__time__Partial');
    expect(h.git.calls).toContain('branch:janitor/reserve/org__joda__time__Partial');
    const state = loadFixerState(join(h.dir, 'state'), nightKey(new Date('2026-03-04T20:00:00Z')));
    expect(Object.keys(state.units).sort()).toEqual([FILE, `reserve:${FILE}`].sort());
    expect(state.startedUnits.sort()).toEqual([FILE, `reserve:${FILE}`].sort());
    expect(statusOf(h, 'm')).toBe('done');
    expect(statusOf(h, 'r')).toBe('done');
  });

  it('test files keep the test-count guard', async () => {
    const h = harness({ entries: [reserve('t', TFILE, 412)], edits: [comment(TFILE, 412)], counts: [100, 99] });
    const s = await h.run();
    expect(s.refused).toBe(1);
    expect(h.queue()[0]?.reason).toContain('test count dropped');
  });
});

describe('fixer: unknown cost', () => {
  it('leaves costUsd unset when Tirion printed no amount, and records it when it did', async () => {
    const unknown = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412)], noCost: true });
    await unknown.run();
    expect(unknown.queue()[0]).toMatchObject({ status: 'done' });
    expect(unknown.queue()[0]?.costUsd).toBeUndefined();
    const known = harness({ entries: [entry('k', FILE, 412)], edits: [edit(FILE, 412)] });
    await known.run();
    expect(known.queue()[0]?.costUsd).toBeCloseTo(0.1);
  });
});
