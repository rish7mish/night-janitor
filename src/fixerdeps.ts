import { requireTargetRepo } from './config.js';
import type { Config } from './config.js';
import type { FixerDeps } from './agents/fixer.js';
import { createGit } from './lib/git.js';
import { nodeExec, toolEnv } from './lib/proc.js';
import type { RunLog } from './lib/runlog.js';
import { createTirionRunner } from './lib/tirion.js';

/** Real wiring: git and mvn get the parent env minus tokens; Tirion gets the strict allowlist. */
export function createFixerDeps(config: Config, runLog: RunLog): FixerDeps {
  const repo = requireTargetRepo(config);
  const env = toolEnv(process.env);
  return {
    config,
    runLog,
    git: createGit(nodeExec, repo, env, 'origin/main', { name: config.gitName, email: config.gitEmail }),
    tirion: createTirionRunner(config),
    verify: (worktree) =>
      nodeExec('mvn', ['-q', '-B', 'test'], { cwd: worktree, timeoutMs: config.mvnTimeoutMs, env, shell: true }),
  };
}
