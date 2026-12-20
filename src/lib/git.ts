import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { assertForkOnly } from '../config.js';
import { isReserveRule, parseDiffU0 } from '../agents/diffguard.js';
import type { ChangedLine } from '../agents/diffguard.js';
import type { Exec } from './proc.js';

export interface WorktreeSpec {
  readonly path: string;
  readonly branch: string;
}

/** Everything the Fixer needs from git. Tests replace it with a fake. */
export interface GitOps {
  /** Ref a fresh unit starts from, and what an unrecorded unit resets to. */
  readonly baseRef: string;
  /** Throws unless origin of the target clone is the fork. */
  verifyOrigin(): Promise<void>;
  fetchOrigin(): Promise<void>;
  /** Create the worktree and branch if missing; reuse them otherwise. */
  ensureWorktree(spec: WorktreeSpec): Promise<void>;
  head(wt: string): Promise<string>;
  headMessage(wt: string): Promise<string>;
  /** True when `sha` is in the history of the worktree's HEAD. */
  isAncestor(wt: string, sha: string): Promise<boolean>;
  /** `git reset --hard <ref>` then `git clean -fd`. */
  resetTo(wt: string, ref: string): Promise<void>;
  /** Discard every uncommitted change, including new files. */
  revert(wt: string): Promise<void>;
  changedFiles(wt: string): Promise<string[]>;
  diffLines(wt: string): Promise<ChangedLine[]>;
  commit(wt: string, file: string, message: string): Promise<string>;
}

/** `owner/repo` from an https or ssh GitHub remote URL. */
export function parseRepoSlug(url: string): string {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (m?.[1] === undefined) throw new Error('origin is not a recognizable GitHub remote');
  return m[1];
}

/**
 * A unit is a file in one phase's flow. Main and test units are keyed by the file path; reserve units (empty-block
 * comments) by `reserve:<file>`, so they have their own worktree, branch, PR and verdict in fixer.json.
 */
export const RESERVE_PREFIX = 'reserve:';
export const isReserveKey = (key: string): boolean => key.startsWith(RESERVE_PREFIX);
export const fileOfKey = (key: string): string => (isReserveKey(key) ? key.slice(RESERVE_PREFIX.length) : key);
export const unitKey = (file: string, rule: string): string => (isReserveRule(rule) ? `${RESERVE_PREFIX}${file}` : file);

/** One worktree per unit: path with the Maven source prefix and `.java` dropped, `/` becomes `__`. */
export function unitSlug(key: string): string {
  const base = fileOfKey(key)
    .replace(/^src\/main\/java\//, '')
    .replace(/\.java$/, '')
    .replace(/[\\/]/g, '__');
  return isReserveKey(key) ? `reserve__${base}` : base;
}

/** `janitor/<slug>` for main and test units, `janitor/reserve/<slug>` for reserve units. */
export function unitBranch(key: string): string {
  return isReserveKey(key) ? `janitor/reserve/${unitSlug(fileOfKey(key))}` : `janitor/${unitSlug(key)}`;
}

/** What the Verifier needs for pushing a unit's branch. Never forces. */
export interface PushOps {
  /** Author emails of commits on the branch that are not on the base ref. */
  branchAuthors(branch: string): Promise<string[]>;
  branchSha(branch: string): Promise<string>;
  /** SHA of the branch on origin, or undefined when it is not there. */
  remoteSha(branch: string): Promise<string | undefined>;
  push(branch: string): Promise<void>;
}

export function createPushOps(exec: Exec, repoPath: string, env: Record<string, string>, baseRef = 'origin/main', gitBin = 'git'): PushOps {
  const git = async (args: string[]): Promise<string> => {
    const r = await exec(gitBin, args, { cwd: repoPath, timeoutMs: 120_000, env });
    if (r.exitCode !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  };
  const lines = (s: string): string[] => s.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  return {
    branchAuthors: async (branch) => lines(await git(['log', `${baseRef}..${branch}`, '--format=%ae'])),
    branchSha: async (branch) => (await git(['rev-parse', `refs/heads/${branch}`])).trim(),
    async remoteSha(branch) {
      const out = await git(['ls-remote', 'origin', `refs/heads/${branch}`]);
      return lines(out)[0]?.split(/\s+/)[0];
    },
    async push(branch) {
      await git(['push', 'origin', branch]);
    },
  };
}

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

const DEFAULT_IDENTITY: GitIdentity = { name: 'Night Janitor', email: '159567093+rish7mish@users.noreply.github.com' };

/** `gitBin` is the absolute path to git (resolved once at startup); the bare name is only for tests. */
export function createGit(
  exec: Exec,
  repoPath: string,
  env: Record<string, string>,
  baseRef = 'origin/main',
  identity?: GitIdentity,
  gitBin = 'git',
): GitOps {
  const who = identity ?? DEFAULT_IDENTITY;
  const git = async (cwd: string, args: string[]): Promise<string> => {
    const r = await exec(gitBin, args, { cwd, timeoutMs: 120_000, env });
    if (r.exitCode !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  };
  const branchExists = async (branch: string): Promise<boolean> => {
    const r = await exec(gitBin, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoPath, timeoutMs: 30_000, env });
    return r.exitCode === 0;
  };
  const head = async (wt: string): Promise<string> => (await git(wt, ['rev-parse', 'HEAD'])).trim();
  const resetTo = async (wt: string, ref: string): Promise<void> => {
    await git(wt, ['reset', '--hard', ref]);
    await git(wt, ['clean', '-fd']);
  };
  return {
    baseRef,
    async verifyOrigin() {
      assertForkOnly(parseRepoSlug(await git(repoPath, ['remote', 'get-url', 'origin'])));
    },
    async fetchOrigin() {
      await git(repoPath, ['fetch', 'origin']);
    },
    async ensureWorktree(spec) {
      if (existsSync(join(spec.path, '.git'))) return;
      await git(repoPath, ['worktree', 'prune']);
      const args = (await branchExists(spec.branch))
        ? ['worktree', 'add', spec.path, spec.branch]
        : ['worktree', 'add', '-b', spec.branch, spec.path, baseRef];
      await git(repoPath, args);
    },
    head,
    async headMessage(wt) {
      return git(wt, ['log', '-1', '--format=%B']);
    },
    async isAncestor(wt, sha) {
      const r = await exec(gitBin, ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: wt, timeoutMs: 30_000, env });
      return r.exitCode === 0;
    },
    resetTo,
    revert: (wt) => resetTo(wt, 'HEAD'),
    async changedFiles(wt) {
      const out = await git(wt, ['status', '--porcelain', '-uall']);
      return out
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => l.slice(3).replace(/^.* -> /, '').replace(/\r$/, ''));
    },
    async diffLines(wt) {
      return parseDiffU0(await git(wt, ['diff', '-U0', '--no-color', 'HEAD']));
    },
    async commit(wt, file, message) {
      await git(wt, ['add', '--', file]);
      await git(wt, ['-c', `user.name=${who.name}`, '-c', `user.email=${who.email}`, 'commit', '-m', message]);
      return head(wt);
    },
  };
}
