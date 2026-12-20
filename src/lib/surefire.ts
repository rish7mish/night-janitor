import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Tests run according to the surefire XML reports in `<worktree>/target/surefire-reports`.
 * Only reports written at or after `sinceMs` count, so a report of a deleted test class cannot hide a drop.
 * Returns undefined when there is no fresh report.
 */
export function countSurefireTests(worktree: string, sinceMs: number): number | undefined {
  const dir = join(worktree, 'target', 'surefire-reports');
  if (!existsSync(dir)) return undefined;
  let total = 0;
  let seen = 0;
  for (const name of readdirSync(dir)) {
    if (!/^TEST-.*\.xml$/.test(name) || statSync(join(dir, name)).mtimeMs < sinceMs) continue;
    const m = /<testsuite\b[^>]*?\btests="(\d+)"/.exec(readFileSync(join(dir, name), 'utf8'));
    if (m?.[1] === undefined) continue;
    total += Number(m[1]);
    seen++;
  }
  return seen === 0 ? undefined : total;
}
