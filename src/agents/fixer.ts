import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from '../config.js';
import { unitBranch, unitKey, unitSlug } from '../lib/git.js';
import type { GitOps } from '../lib/git.js';
import { loadFixerState, nightKey, saveFixerState } from '../lib/fixerstate.js';
import type { FixerState } from '../lib/fixerstate.js';
import type { ExecResult } from '../lib/proc.js';
import type { RunLog } from '../lib/runlog.js';
import { buildPrompt, parseCost, saysNotPresent } from '../lib/tirion.js';
import type { TirionRunner } from '../lib/tirion.js';
import { checkDiff, isTestFile } from './diffguard.js';
import { groupByUnit, loadQueue, updateEntry } from './scout.js';
import type { KeyedUnit, QueueEntry } from './scout.js';

type WorkUnit = KeyedUnit;

export interface FixerDeps {
  readonly config: Config;
  readonly runLog: RunLog;
  readonly git: GitOps;
  readonly tirion: TirionRunner;
  /** Runs `mvn -q -B test` in the worktree. */
  readonly verify: (worktree: string) => Promise<ExecResult>;
  /** Online `mvn -B test` for the preflight; falls back to `verify`. */
  readonly verifyOnline?: (worktree: string) => Promise<ExecResult>;
  /** Tests run per the surefire reports written at or after `sinceMs`; undefined when there are none. */
  readonly testCount: (worktree: string, sinceMs: number) => Promise<number | undefined>;
  readonly now?: () => Date;
  /** Override of MIN_REAL_VERIFY_MS (tests with instant fake mvn runs). */
  readonly minVerifyMs?: number;
}

export interface FixerOptions {
  /** Only this unit (repo-relative file). */
  readonly file?: string;
  /** Maximum number of issues to attempt in this run. */
  readonly limit?: number;
}

export type StopReason = 'stop-file' | 'max-cost' | 'max-prs' | 'limit' | 'infra_error';

/** Consecutive verify infrastructure errors after which the night stops. */
export const MAX_INFRA_STREAK = 3;
/** A failing verify faster than this never reached the tests: mvn did not really run. */
export const MIN_REAL_VERIFY_MS = 3000;
const LOG_TAIL_CHARS = 2000;

export interface FixerSummary {
  done: number;
  alreadyResolved: number;
  refused: number;
  skipped: number;
  costUsd: number;
  stoppedBy?: StopReason;
}

interface RunCtx {
  readonly deps: FixerDeps;
  readonly state: FixerState;
  readonly summary: FixerSummary;
  /** Test files: tests run before the unit's first fix; every later run must match it exactly. */
  readonly baselines: Map<string, number>;
  remaining: number;
  /** True when Tirion's cost for the current issue could not be read (PR body then shows a dash). */
  costUnknown: boolean;
}

type AttemptResult =
  | { readonly kind: 'committed'; readonly sha: string }
  | { readonly kind: 'resolved'; readonly reason: string }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'tests-failed'; readonly output: string }
  | { readonly kind: 'infra-error'; readonly reason: string };

const MAX_FAILURE_CHARS = 4000;

/** Pure: why the Fixer must stop before the next step, if it must. */
export function stopReason(
  config: Pick<Config, 'stopFile' | 'maxCostUsd' | 'maxPrsPerNight'>,
  state: Pick<FixerState, 'costUsd' | 'startedUnits' | 'infraStreak'>,
  startsNewUnit: boolean,
): StopReason | undefined {
  if (existsSync(config.stopFile)) return 'stop-file';
  if ((state.infraStreak ?? 0) >= MAX_INFRA_STREAK) return 'infra_error';
  if (state.costUsd >= config.maxCostUsd) return 'max-cost';
  if (startsNewUnit && state.startedUnits.length >= config.maxPrsPerNight) return 'max-prs';
  return undefined;
}

/** 7 numbered lines around the issue line, or undefined when the file cannot be read. */
export function readSnippet(path: string, line: number): string | undefined {
  if (!existsSync(path)) return undefined;
  const all = readFileSync(path, 'utf8').split(/\r?\n/);
  const from = Math.max(1, line - 3);
  const to = Math.min(all.length, line + 3);
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(`${n}: ${all[n - 1] ?? ''}`);
  return out.join('\n');
}

export function commitMessage(entry: QueueEntry): string {
  return `fix(sonar): ${entry.rule} ${entry.file}:${entry.line} [${entry.key}]`;
}

function isPending(stateDir: string, key: string): boolean {
  return loadQueue(stateDir).find((e) => e.key === key)?.status === 'pending';
}

function emit(run: RunCtx, event: string, detail: unknown, issueKey?: string): void {
  run.deps.runLog.log({ step: 'fixer', agent: 'fixer', event, detail, ...(issueKey === undefined ? {} : { issueKey }) });
}

function save(run: RunCtx): void {
  saveFixerState(run.deps.config.stateDir, run.state);
}

function unitPaths(config: Config, key: string): { slug: string; wt: string; branch: string } {
  const slug = unitSlug(key);
  return { slug, wt: resolve(config.worktreesDir, slug), branch: unitBranch(key) };
}

/**
 * Create or reuse the unit's worktree and make it clean. Idempotent: after a crash it first adopts a
 * commit that was made but not yet recorded, then resets to the last recorded commit (or base).
 */
async function prepareUnit(run: RunCtx, unit: WorkUnit): Promise<string> {
  const { git, config } = run.deps;
  const { wt, branch } = unitPaths(config, unit.key);
  await git.ensureWorktree({ path: wt, branch });
  const unitState = (run.state.units[unit.key] ??= { branch });
  await checkStateMismatch(run, unit, wt);
  const head = await git.head(wt);
  if (head !== unitState.lastCommit) await adoptUnrecordedCommit(run, unit, wt, head);
  const target = unitState.lastCommit ?? git.baseRef;
  await git.resetTo(wt, target);
  save(run);
  emit(run, 'worktree_ready', { file: unit.file, branch, resetTo: target });
  return wt;
}

/**
 * If the recorded lastCommit is not in the branch history (e.g. after a manual reset), restart the unit
 * from the base ref and put its orphaned done entries back to pending.
 */
async function checkStateMismatch(run: RunCtx, unit: WorkUnit, wt: string): Promise<void> {
  const { git, config } = run.deps;
  const unitState = run.state.units[unit.key];
  const recorded = unitState?.lastCommit;
  if (unitState === undefined || recorded === undefined) return;
  if (await git.isAncestor(wt, recorded)) return;
  const orphaned: string[] = [];
  for (const e of loadQueue(config.stateDir)) {
    if (unitKey(e.file, e.rule) !== unit.key || e.status !== 'done' || e.commit === undefined) continue;
    if (await git.isAncestor(wt, e.commit)) continue;
    updateEntry(config.stateDir, e.key, { status: 'pending' });
    orphaned.push(e.key);
  }
  delete unitState.lastCommit;
  save(run);
  emit(run, 'state_mismatch', { file: unit.file, recordedCommit: recorded, restartFrom: git.baseRef, requeued: orphaned });
}

async function adoptUnrecordedCommit(run: RunCtx, unit: WorkUnit, wt: string, head: string): Promise<void> {
  const message = await run.deps.git.headMessage(wt);
  const hit = unit.entries.find((e) => message.includes(`[${e.key}]`));
  if (hit === undefined) return;
  const unitState = run.state.units[unit.key];
  if (unitState === undefined) return;
  unitState.lastCommit = head;
  save(run);
  updateEntry(run.deps.config.stateDir, hit.key, { status: 'done', commit: head });
  run.summary.done++;
  emit(run, 'recovered_commit', { commit: head }, hit.key);
}

function addCost(run: RunCtx, stdout: string, stderr: string, key: string): number {
  const cost = parseCost(stdout) ?? parseCost(stderr);
  if (cost === undefined) {
    emit(run, 'cost_unparsed', 'no $ amount on the final line; counted as 0', key);
    run.costUnknown = true;
    return 0;
  }
  run.state.costUsd += cost;
  save(run);
  return cost;
}

async function attemptFix(run: RunCtx, wt: string, entry: QueueEntry, failure: string | undefined, attempt: number): Promise<AttemptResult> {
  const { git, tirion, verify } = run.deps;
  const snippet = readSnippet(join(wt, entry.file), entry.line);
  if (snippet === undefined) return { kind: 'refused', reason: 'target file not found in worktree' };

  // First attempt: the main model; the retry after a failed `mvn test`: the retry model (default: the same).
  const { config } = run.deps;
  const model = attempt === 1 ? config.tirionModel : config.tirionRetryModel;
  const t = await tirion(wt, buildPrompt({ ...entry, snippet, failure }), { model });
  const cost = addCost(run, t.stdout, t.stderr, entry.key);
  const profile = config.tirionProviderProfile === '' ? {} : { profile: config.tirionProviderProfile };
  emit(run, 'tirion', { attempt, model, ...profile, durationMs: t.durationMs, exitCode: t.exitCode, timedOut: t.timedOut, costUsd: cost }, entry.key);
  if (t.timedOut || t.exitCode !== 0) {
    await git.revert(wt);
    return { kind: 'refused', reason: t.timedOut ? 'tirion timed out' : `tirion exited with ${t.exitCode}` };
  }

  const guard = checkDiff({
    files: await git.changedFiles(wt),
    lines: await git.diffLines(wt),
    target: entry.file,
    issueLine: entry.line,
    rule: entry.rule,
    testFile: isTestFile(entry.file),
  });
  emit(run, 'diff_guard', guard, entry.key);
  const notPresent = saysNotPresent(t.stdout);
  if (guard.verdict === 'empty') return { kind: 'resolved', reason: notPresent ? 'NOT_PRESENT' : 'empty diff' };
  if (notPresent || guard.verdict === 'reject') {
    await git.revert(wt);
    const reason = guard.verdict === 'reject' ? guard.reason : 'tirion said NOT_PRESENT but changed files';
    return { kind: 'refused', reason };
  }
  return verifyAndCommit(run, wt, entry, attempt, verify);
}

/** Test files only: the tests run after a fix must equal the baseline. Returns the refusal reason, if any. */
async function testCountProblem(run: RunCtx, wt: string, entry: QueueEntry, startedMs: number): Promise<string | undefined> {
  if (!isTestFile(entry.file)) return undefined;
  const baseline = run.baselines.get(unitKey(entry.file, entry.rule));
  const count = await run.deps.testCount(wt, startedMs - 1000);
  emit(run, 'test_count', { baseline: baseline ?? null, count: count ?? null }, entry.key);
  if (baseline === undefined || count === undefined) return 'test count unavailable';
  if (count < baseline) return `test count dropped (${baseline} -> ${count})`;
  return count === baseline ? undefined : `test count changed (${baseline} -> ${count})`;
}

/** Runs mvn once before the first fix of a test unit and records how many tests it ran. */
async function recordBaseline(run: RunCtx, wt: string, file: string): Promise<boolean> {
  const started = Date.now();
  const v = await run.deps.verify(wt);
  const durationMs = Date.now() - started;
  const count = v.exitCode === 0 && !v.timedOut ? await run.deps.testCount(wt, started - 1000) : undefined;
  const failed = v.exitCode !== 0 || v.timedOut;
  const infra = failed && !v.timedOut && (durationMs < (run.deps.minVerifyMs ?? MIN_REAL_VERIFY_MS) || (await run.deps.testCount(wt, started - 1000)) === undefined);
  emit(run, 'test_baseline', { file, exitCode: v.exitCode, timedOut: v.timedOut, durationMs, count: count ?? null, ...(failed ? { output: tail(v) } : {}) });
  noteVerify(run, infra, file);
  if (count === undefined) return false;
  run.baselines.set(file, count);
  return true;
}

const tail = (v: ExecResult): string => `${v.stdout}\n${v.stderr}`.trim().slice(-LOG_TAIL_CHARS);

/** Tracks consecutive infrastructure errors in fixer.json so they survive across units. */
function noteVerify(run: RunCtx, infra: boolean, where: string): void {
  const before = run.state.infraStreak ?? 0;
  if (infra) run.state.infraStreak = before + 1;
  else delete run.state.infraStreak;
  if (infra || before > 0) save(run);
  if (infra) emit(run, 'verify_infra_error', { where, streak: run.state.infraStreak });
}

async function verifyAndCommit(
  run: RunCtx,
  wt: string,
  entry: QueueEntry,
  attempt: number,
  verify: FixerDeps['verify'],
): Promise<AttemptResult> {
  const started = Date.now();
  const v = await verify(wt);
  const durationMs = Date.now() - started;
  const failed = v.exitCode !== 0 || v.timedOut;
  emit(run, 'verify', { attempt, exitCode: v.exitCode, timedOut: v.timedOut, durationMs, ...(failed ? { output: tail(v) } : {}) }, entry.key);
  // mvn that dies in <3s or leaves no surefire reports never ran the tests: infrastructure, not the fix's fault.
  const infra = failed && !v.timedOut && (durationMs < (run.deps.minVerifyMs ?? MIN_REAL_VERIFY_MS) || (await run.deps.testCount(wt, started - 1000)) === undefined);
  noteVerify(run, infra, entry.file);
  if (infra) {
    await run.deps.git.revert(wt);
    return { kind: 'infra-error', reason: `mvn failed in ${durationMs} ms or left no surefire reports` };
  }
  if (v.exitCode === 0 && !v.timedOut) {
    const countProblem = await testCountProblem(run, wt, entry, started);
    if (countProblem !== undefined) {
      await run.deps.git.revert(wt);
      return { kind: 'refused', reason: countProblem };
    }
    const sha = await run.deps.git.commit(wt, entry.file, commitMessage(entry));
    return { kind: 'committed', sha };
  }
  await run.deps.git.revert(wt);
  if (v.timedOut) return { kind: 'refused', reason: 'mvn test timed out' };
  return { kind: 'tests-failed', output: `${v.stdout}\n${v.stderr}`.trim().slice(-MAX_FAILURE_CHARS) };
}

function recordOutcome(run: RunCtx, unit: WorkUnit, entry: QueueEntry, result: AttemptResult, startedMs: number, costBefore: number): void {
  const { config } = run.deps;
  if (result.kind === 'infra-error') {
    // The issue stays pending: it was not judged.
    run.summary.skipped++;
    emit(run, 'issue_outcome', { outcome: 'infra-error', reason: result.reason, durationMs: Date.now() - startedMs }, entry.key);
    return;
  }
  const base = { durationMs: Date.now() - startedMs, costUsd: Number((run.state.costUsd - costBefore).toFixed(4)) };
  if (result.kind === 'committed') {
    const unitState = run.state.units[unit.key];
    if (unitState !== undefined) unitState.lastCommit = result.sha;
    save(run);
    const cost = run.costUnknown ? {} : { costUsd: base.costUsd };
    updateEntry(config.stateDir, entry.key, { status: 'done', commit: result.sha, ...cost });
    run.summary.done++;
    emit(run, 'issue_outcome', { outcome: 'done', commit: result.sha, ...base }, entry.key);
    emit(run, 'checkpoint', { unit: unit.file, lastCommit: result.sha }, entry.key);
    return;
  }
  const resolved = result.kind === 'resolved';
  const reason = result.kind === 'tests-failed' ? 'tests failed after retry' : (result as { reason: string }).reason;
  updateEntry(config.stateDir, entry.key, { status: resolved ? 'already-resolved' : 'refused', reason });
  if (resolved) run.summary.alreadyResolved++;
  else run.summary.refused++;
  emit(run, 'issue_outcome', { outcome: resolved ? 'already-resolved' : 'refused', reason, ...base }, entry.key);
}

async function fixIssue(run: RunCtx, unit: WorkUnit, wt: string, entry: QueueEntry): Promise<void> {
  const started = Date.now();
  const costBefore = run.state.costUsd;
  run.costUnknown = false;
  emit(run, 'issue_start', { rule: entry.rule, file: entry.file, line: entry.line }, entry.key);
  let result = await attemptFix(run, wt, entry, undefined, 1);
  if (result.kind === 'tests-failed') result = await attemptFix(run, wt, entry, result.output, 2);
  recordOutcome(run, unit, entry, result, started, costBefore);
}

/** Returns a StopReason when the unit was cut short. */
async function processUnit(run: RunCtx, unit: WorkUnit): Promise<StopReason | undefined> {
  const { config } = run.deps;
  const isNew = !run.state.startedUnits.includes(unit.key);
  const early = limitStop(run, isNew);
  if (early !== undefined) return early;
  if (isNew) {
    run.state.startedUnits.push(unit.key);
    save(run);
  }
  const wt = await prepareUnit(run, unit);
  emit(run, 'unit_start', { file: unit.file, issues: unit.entries.length });
  // prepareUnit may have requeued orphaned entries (state_mismatch); re-read the unit from the queue.
  const entries = groupByUnit(loadQueue(config.stateDir)).find((u) => u.key === unit.key)?.entries ?? unit.entries;
  const pending = entries.filter((e) => isPending(config.stateDir, e.key));
  if (isTestFile(unit.file) && pending.length > 0 && !(await recordBaseline(run, wt, unit.key))) {
    // No trustworthy test count: leave the issues pending for another night instead of burning them.
    run.summary.skipped += pending.length;
    emit(run, 'unit_skipped', { file: unit.file, reason: 'test baseline unavailable (mvn failed or no surefire reports)' });
    return undefined;
  }
  for (const entry of entries) {
    if (!isPending(config.stateDir, entry.key)) {
      run.summary.skipped++;
      continue;
    }
    const stop = limitStop(run, false);
    if (stop !== undefined) return stop;
    run.remaining--;
    await fixIssue(run, unit, wt, entry);
  }
  emit(run, 'unit_end', { file: unit.file });
  return undefined;
}

function limitStop(run: RunCtx, startsNewUnit: boolean): StopReason | undefined {
  const reason = run.remaining <= 0 ? 'limit' : stopReason(run.deps.config, run.state, startsNewUnit);
  if (reason !== undefined) emit(run, 'stopped', { reason, costUsd: run.state.costUsd, unitsStarted: run.state.startedUnits.length });
  return reason;
}

export async function runFixer(deps: FixerDeps, opts: FixerOptions = {}): Promise<FixerSummary> {
  const { config } = deps;
  await deps.git.verifyOrigin();
  await deps.git.fetchOrigin();
  const state = loadFixerState(config.stateDir, nightKey((deps.now ?? (() => new Date()))()));
  const summary: FixerSummary = { done: 0, alreadyResolved: 0, refused: 0, skipped: 0, costUsd: state.costUsd };
  const run: RunCtx = { deps, state, summary, baselines: new Map(), remaining: opts.limit ?? Number.POSITIVE_INFINITY, costUnknown: false };
  const units = groupByUnit(loadQueue(config.stateDir)).filter((u) => opts.file === undefined || u.key === opts.file);
  emit(run, 'fixer_start', { units: units.length, file: opts.file ?? null, limit: opts.limit ?? null });
  for (const unit of units) {
    const stop = await processUnit(run, unit);
    if (stop !== undefined) {
      summary.stoppedBy = stop;
      break;
    }
  }
  summary.costUsd = state.costUsd;
  emit(run, 'fixer_end', summary);
  return summary;
}
