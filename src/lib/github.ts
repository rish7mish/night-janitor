import { FORK_REPO, assertForkOnly } from '../config.js';
import type { Exec } from './proc.js';

export interface PrRef {
  readonly number: number;
  readonly url: string;
}

/** GitHub operations the Verifier needs. There is deliberately no merge. */
export interface GhOps {
  findOpenPr(branch: string): Promise<PrRef | undefined>;
  createDraftPr(branch: string, title: string, body: string): Promise<PrRef>;
  markReady(pr: number): Promise<void>;
  comment(pr: number, body: string): Promise<void>;
}

export function parsePrUrl(text: string): PrRef {
  const m = /(https:\/\/github\.com\/[^\s]+\/pull\/(\d+))/.exec(text);
  if (m?.[1] === undefined || m[2] === undefined) throw new Error('gh did not print a pull request URL');
  return { number: Number(m[2]), url: m[1] };
}

export interface IssueRef {
  readonly number: number;
  readonly url: string;
  readonly title: string;
}

/** Issue operations of the Reporter. Bodies travel as files (--body-file), never on the command line. */
export interface IssueOps {
  /** The issue with exactly this title (open or closed), if any. */
  findIssue(title: string): Promise<IssueRef | undefined>;
  createIssue(title: string, bodyFile: string): Promise<IssueRef>;
  updateIssue(issue: number, title: string, bodyFile: string): Promise<void>;
}

export function parseIssueUrl(text: string): { number: number; url: string } {
  const m = /(https:\/\/github\.com\/[^\s]+\/issues\/(\d+))/.exec(text);
  if (m?.[1] === undefined || m[2] === undefined) throw new Error('gh did not print an issue URL');
  return { number: Number(m[2]), url: m[1] };
}

function ghRunner(exec: Exec, cwd: string, env: Record<string, string>, repo: string, ghBin: string) {
  assertForkOnly(repo);
  return async (args: string[]): Promise<string> => {
    const r = await exec(ghBin, args, { cwd, timeoutMs: 120_000, env });
    if (r.exitCode !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  };
}

/** Every command carries --repo explicitly, and only for the fork. */
export function createGhIssues(exec: Exec, cwd: string, env: Record<string, string>, repo: string = FORK_REPO, ghBin = 'gh'): IssueOps {
  const gh = ghRunner(exec, cwd, env, repo, ghBin);
  return {
    async findIssue(title) {
      // A plain recent-issues listing, not `--search`: the search index lags and would let a re-run create a duplicate.
      const out = await gh(['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '200', '--json', 'number,title,url']);
      const list = JSON.parse(out === '' ? '[]' : out) as IssueRef[];
      return list.find((i) => i.title === title);
    },
    async createIssue(title, bodyFile) {
      const out = await gh(['issue', 'create', '--repo', repo, '--title', title, '--body-file', bodyFile]);
      return { ...parseIssueUrl(out), title };
    },
    async updateIssue(issue, title, bodyFile) {
      await gh(['issue', 'edit', String(issue), '--repo', repo, '--title', title, '--body-file', bodyFile]);
    },
  };
}

/** Every command carries --repo explicitly: on forks gh would otherwise default to upstream. */
export function createGh(exec: Exec, cwd: string, env: Record<string, string>, repo: string = FORK_REPO, ghBin = 'gh'): GhOps {
  const gh = ghRunner(exec, cwd, env, repo, ghBin);
  return {
    async findOpenPr(branch) {
      const out = await gh(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number,url']);
      const list = JSON.parse(out === '' ? '[]' : out) as PrRef[];
      return list[0];
    },
    async createDraftPr(branch, title, body) {
      const out = await gh(['pr', 'create', '--repo', repo, '--base', 'main', '--head', branch, '--draft', '--title', title, '--body', body]);
      return parsePrUrl(out);
    },
    async markReady(pr) {
      await gh(['pr', 'ready', String(pr), '--repo', repo]);
    },
    async comment(pr, body) {
      await gh(['pr', 'comment', String(pr), '--repo', repo, '--body', body]);
    },
  };
}
