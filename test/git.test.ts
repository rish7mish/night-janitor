import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createGit, parseRepoSlug, unitSlug } from '../src/lib/git.js';
import { nodeExec, toolEnv } from '../src/lib/proc.js';
import type { Exec } from '../src/lib/proc.js';
import { loadConfig } from '../src/config.js';

const env = {
  ...toolEnv(process.env),
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const r = await nodeExec('git', args, { cwd, timeoutMs: 30_000, env });
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

describe('git helpers', () => {
  it('parseRepoSlug handles https and ssh', () => {
    expect(parseRepoSlug('https://github.com/rish7mish/joda-time.git\n')).toBe('rish7mish/joda-time');
    expect(parseRepoSlug('git@github.com:rish7mish/joda-time.git')).toBe('rish7mish/joda-time');
    expect(parseRepoSlug('https://github.com/JodaOrg/joda-time')).toBe('JodaOrg/joda-time');
    expect(() => parseRepoSlug('/some/local/path')).toThrow();
  });
  it('unitSlug is filesystem-safe', () => {
    expect(unitSlug('src/main/java/org/joda/time/Partial.java')).toBe('org__joda__time__Partial');
  });
});

describe('commit identity', () => {
  it('passes -c user.name/user.email on the commit command', async () => {
    const calls: string[][] = [];
    const exec: Exec = async (_c, args) => {
      calls.push([...args]);
      return { exitCode: 0, stdout: 'sha\n', stderr: '', timedOut: false };
    };
    const g = createGit(exec, 'repo', {}, 'origin/main', { name: 'Bot', email: 'bot@x' });
    await g.commit('wt', 'A.java', 'msg');
    const commit = calls.find((a) => a.includes('commit'));
    expect(commit).toEqual(['-c', 'user.name=Bot', '-c', 'user.email=bot@x', 'commit', '-m', 'msg']);
  });
  it('config defaults and overrides', () => {
    expect(loadConfig({}).gitName).toBe('Night Janitor');
    expect(loadConfig({}).gitEmail).toBe('159567093+rish7mish@users.noreply.github.com');
    expect(loadConfig({ JANITOR_GIT_NAME: 'X', JANITOR_GIT_EMAIL: 'x@y' })).toMatchObject({ gitName: 'X', gitEmail: 'x@y' });
  });
});

describe('createGit against a real temp repo', () => {
  const root = mkdtempSync(join(tmpdir(), 'nj-git-'));
  const repo = join(root, 'repo');
  const wt = join(root, 'wt', 'unit');
  const FILE = 'A.java';
  const git = createGit(nodeExec, repo, env, 'main');

  beforeAll(async () => {
    await nodeExec('git', ['init', '-b', 'main', repo], { cwd: root, timeoutMs: 30_000, env });
    writeFileSync(join(repo, FILE), 'one\ntwo\nthree\n');
    await sh(repo, 'add', '.');
    await sh(repo, 'commit', '-m', 'init');
  });

  it('verifyOrigin accepts the fork and rejects anything else', async () => {
    await sh(repo, 'remote', 'add', 'origin', 'https://github.com/JodaOrg/joda-time.git');
    await expect(git.verifyOrigin()).rejects.toThrow(/Refusing/);
    await sh(repo, 'remote', 'set-url', 'origin', 'https://github.com/rish7mish/joda-time.git');
    await expect(git.verifyOrigin()).resolves.toBeUndefined();
  });

  it('creates the worktree once and reuses it', async () => {
    await git.ensureWorktree({ path: wt, branch: 'janitor/unit' });
    expect(existsSync(join(wt, FILE))).toBe(true);
    await git.ensureWorktree({ path: wt, branch: 'janitor/unit' });
    expect(await sh(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('janitor/unit');
  });

  it('reports changed and stray files, and revert removes both', async () => {
    writeFileSync(join(wt, FILE), 'one\nTWO\nthree\n');
    writeFileSync(join(wt, 'stray.txt'), 'x');
    expect((await git.changedFiles(wt)).sort()).toEqual([FILE, 'stray.txt']);
    expect(await git.diffLines(wt)).toEqual([
      { kind: 'removed', oldLine: 2, text: 'two' },
      { kind: 'added', oldLine: 2, text: 'TWO' },
    ]);
    await git.revert(wt);
    expect(await git.changedFiles(wt)).toEqual([]);
    expect(existsSync(join(wt, 'stray.txt'))).toBe(false);
  });

  it('commits only the target file and resets back to an earlier commit', async () => {
    const before = await git.head(wt);
    writeFileSync(join(wt, FILE), 'one\nTWO\nthree\n');
    writeFileSync(join(wt, 'stray.txt'), 'x');
    const sha = await git.commit(wt, FILE, 'fix(sonar): java:S1125 A.java:2 [KEY]');
    expect(sha).not.toBe(before);
    expect(await git.headMessage(wt)).toContain('[KEY]');
    expect(await git.changedFiles(wt)).toEqual(['stray.txt']);
    await git.resetTo(wt, before);
    expect(await git.head(wt)).toBe(before);
    expect(existsSync(join(wt, 'stray.txt'))).toBe(false);
  });
});
