/**
 * Diff guard: decides whether the diff a fixer produced is small and local enough to keep.
 * Pure functions only; git output is parsed by parseDiffU0.
 */

export interface ChangedLine {
  readonly kind: 'added' | 'removed';
  /** Line number in the original (HEAD) file. For added lines: the nearest original line. */
  readonly oldLine: number;
  readonly text: string;
}

export type GuardVerdict =
  | { readonly verdict: 'empty' }
  | { readonly verdict: 'ok'; readonly counted: number }
  | { readonly verdict: 'reject'; readonly reason: string };

export interface GuardInput {
  /** Every file git reports as changed (including untracked). */
  readonly files: readonly string[];
  readonly lines: readonly ChangedLine[];
  readonly target: string;
  readonly issueLine: number;
  readonly rule: string;
  /** Test files get the stricter guard: no assertion-ish line may be added or removed. */
  readonly testFile?: boolean;
}

/** Rules of the reserve phase ("document empty blocks"): the only allowed change is an added comment. */
export const RESERVE_RULES: readonly string[] = ['java:S108', 'java:S1186'];
export const isReserveRule = (rule: string): boolean => RESERVE_RULES.includes(rule);

export const WINDOW = 6;
export const MAX_COUNTED_LINES = 10;
export const MAX_COMMENT_RUN = 30;

/** Test files: any added or removed line containing one of these is rejected (case-insensitive, deliberately blunt). */
const TEST_FORBIDDEN = /assert|fail\(|@Test|@Before|@After|expect|verify\(|Assert\./i;

export function isTestFile(file: string): boolean {
  return file.startsWith('src/test/');
}

const BRACE_ONLY = /^\s*\}\s*$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parse `git diff -U0` output into changed lines. */
export function parseDiffU0(diff: string): ChangedLine[] {
  const out: ChangedLine[] = [];
  let inHunk = false;
  let oldStart = 0;
  let oldCount = 0;
  let removedIdx = 0;
  let addedIdx = 0;
  for (const raw of diff.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('diff --git')) {
      inHunk = false;
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      inHunk = true;
      oldStart = Number(hunk[1]);
      oldCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
      removedIdx = 0;
      addedIdx = 0;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('-')) {
      out.push({ kind: 'removed', oldLine: oldStart + removedIdx++, text: line.slice(1) });
    } else if (line.startsWith('+')) {
      const anchor = oldCount === 0 ? oldStart : oldStart + Math.min(addedIdx, oldCount - 1);
      addedIdx++;
      out.push({ kind: 'added', oldLine: anchor, text: line.slice(1) });
    }
  }
  return out;
}

export function isCommentLine(text: string): boolean {
  const s = text.trim();
  return s.startsWith('//') || s.startsWith('/*') || s.startsWith('*') || s.endsWith('*/');
}

/** Original line numbers of removed comment lines contiguous with the issue line (S125), max 30. */
export function contiguousCommentRun(lines: readonly ChangedLine[], issueLine: number): ReadonlySet<number> {
  const removed = new Set(lines.filter((l) => l.kind === 'removed' && isCommentLine(l.text)).map((l) => l.oldLine));
  const seed = [issueLine, issueLine + 1, issueLine - 1].find((n) => removed.has(n));
  if (seed === undefined) return new Set();
  let first = seed;
  let last = seed;
  while (removed.has(first - 1)) first--;
  while (removed.has(last + 1)) last++;
  if (last - first + 1 > MAX_COMMENT_RUN) return new Set();
  const run = new Set<number>();
  for (let n = first; n <= last; n++) run.add(n);
  return run;
}

function isExempt(line: ChangedLine, rule: string, commentRun: ReadonlySet<number>): boolean {
  if (line.kind !== 'removed') return false;
  if (rule === 'java:S1066' && BRACE_ONLY.test(line.text)) return true;
  return rule === 'java:S125' && isCommentLine(line.text) && commentRun.has(line.oldLine);
}

function rejection(reason: string): GuardVerdict {
  return { verdict: 'reject', reason };
}

export function checkDiff(input: GuardInput): GuardVerdict {
  const { files, lines, target, issueLine, rule } = input;
  if (files.length === 0) return { verdict: 'empty' };
  const other = files.find((f) => f !== target);
  if (other !== undefined) return rejection(`changed a file other than the target: ${other}`);
  if (lines.length === 0) return rejection('target file changed but no line changes were found');
  if (isReserveRule(rule)) {
    // Comment-only: any removed line, and any added line that is not a comment, rejects (this also rules out code changes in test files).
    const bad = lines.find((l) => l.kind !== 'added' || !isCommentLine(l.text));
    if (bad !== undefined) {
      return rejection(`reserve rule ${rule}: only added comment lines are allowed, but ${bad.kind === 'added' ? 'an added line is not a comment' : 'a line was removed or changed'} (line ${bad.oldLine})`);
    }
  } else if (input.testFile === true) {
    const hit = lines.find((l) => TEST_FORBIDDEN.test(l.text));
    if (hit !== undefined) {
      const token = TEST_FORBIDDEN.exec(hit.text)?.[0] ?? '?';
      return rejection(`test file: ${hit.kind} line ${hit.oldLine} contains "${token}"`);
    }
  }
  const run = contiguousCommentRun(lines, issueLine);
  let counted = 0;
  for (const line of lines) {
    const exempt = isExempt(line, rule, run);
    if (!exempt && Math.abs(line.oldLine - issueLine) > WINDOW) {
      return rejection(`line ${line.oldLine} is outside +/-${WINDOW} of issue line ${issueLine}`);
    }
    if (!exempt) counted++;
  }
  if (counted > MAX_COUNTED_LINES) return rejection(`${counted} changed lines exceeds the limit of ${MAX_COUNTED_LINES}`);
  return { verdict: 'ok', counted };
}
