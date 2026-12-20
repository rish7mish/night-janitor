import { rmSync, statfsSync } from 'node:fs';
import { resolve } from 'node:path';
import { unitSlug } from './git.js';

/** Deletes <worktree>/target of a unit (build output, can be hundreds of MB). Errors are ignored. */
export function cleanTarget(worktreesDir: string, unitKeyOrFile: string): boolean {
  try {
    rmSync(resolve(worktreesDir, unitSlug(unitKeyOrFile), 'target'), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Free space in GB (one decimal) on the volume holding `path`, or undefined when it cannot be read. */
export function freeDiskGb(path: string): number | undefined {
  try {
    const s = statfsSync(path);
    return Math.round((Number(s.bavail) * Number(s.bsize)) / 1e8) / 10;
  } catch {
    return undefined;
  }
}

/** Exit codes of `night`: the supervisor restarts on 3 and 4 only. */
export const EXIT_OK = 0;
export const EXIT_FATAL = 1;
export const EXIT_RETRY = 3;
export const EXIT_INFRA = 4;

export function exitCodeForStatus(status: string): number {
  if (status === 'succeeded' || status === 'stopped') return EXIT_OK;
  return status === 'infra_error' ? EXIT_INFRA : EXIT_RETRY;
}
