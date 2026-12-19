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

/** Every command carries --repo explicitly: on forks gh would otherwise default to upstream. */
export function createGh(exec: Exec, cwd: string, env: Record<string, string>, repo: string = FORK_REPO): GhOps {
  assertForkOnly(repo);
  const gh = async (args: string[]): Promise<string> => {
    const r = await exec('gh', args, { cwd, timeoutMs: 120_000, env });
    if (r.exitCode !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  };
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
