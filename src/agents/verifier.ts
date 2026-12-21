import { assertForkOnly, buildTiers, reserveTiers } from '../config.js';
import type { Config, RuleTier } from '../config.js';
import { loadFixerState, nightKey, saveFixerState } from '../lib/fixerstate.js';
import type { FixerState, FollowUpState, UnitState, UnitStatus } from '../lib/fixerstate.js';
import { fileOfKey, isReserveKey, unitBranch, unitKey } from '../lib/git.js';
import type { GitOps, PushOps } from '../lib/git.js';
import type { GhOps, PrRef } from '../lib/github.js';
import type { RunLog } from '../lib/runlog.js';
import type { SonarIssue, SonarPr } from '../lib/sonar.js';
import { classify, loadQueue, toRelativePath } from './scout.js';
import type { QueueEntry } from './scout.js';

/** The Sonar calls the Verifier makes, bound to one project. */
export interface SonarPrApi {
  listPullRequests(): Promise<readonly SonarPr[]>;
  gateStatus(pr: number): Promise<string>;
  newIssues(pr: number): Promise<readonly SonarIssue[]>;
}

export interface VerifierDeps {
  readonly config: Config;
  readonly runLog: RunLog;
  readonly git: GitOps;
  readonly push: PushOps;
  readonly gh: GhOps;
  readonly sonar: SonarPrApi;
  readonly sleep: (ms: number) => Promise<void>;
  /** Epoch milliseconds. */
  readonly now: () => number;
  /**
   * Fixes new SonarQube issues of this unit on the same branch (same guards, mvn verify and identity as the Fixer).
   * Absent = no follow-up: new issues leave the unit as needs-you.
   */
  readonly followUp?: (file: string, issues: readonly SonarIssue[]) => Promise<{ readonly fixed: number; readonly refused: number }>;
  /**
   * Graph routing: instead of fixing here, `verifyUnitStep` queues the issues (`queueFollowUp`), records the round in
   * fixer.json and returns a follow-up request; the workflow routes back to the unit's fix step and calls it again.
   */
  readonly followUpRouting?: boolean;
  readonly queueFollowUp?: (file: string, issues: readonly SonarIssue[]) => void;
}

export interface VerifyOutcome {
  readonly status: UnitStatus;
  readonly reason?: string;
  readonly pr?: number;
}

/** Returned (graph routing only) when SonarQube found new fixable issues and the workflow must run the unit's fix step again. */
export interface FollowUpRequest {
  readonly status: 'follow-up';
  readonly round: number;
  readonly issues: readonly string[];
  readonly pr: number;
}

export type VerifyStepOutcome = VerifyOutcome | FollowUpRequest;

export type Freshness =
  | { readonly kind: 'ready'; readonly evidence: 'commit-sha' | 'analysis-date' }
  | { readonly kind: 'stale' | 'pending'; readonly reason: string };

export const VERIFIED_COMMENT = 'Verified by SonarQube PR analysis';

/**
 * Has SonarQube analysed the commit we pushed? Prefers the analysed commit SHA; when the API
 * reports none, falls back to analysisDate being later than our push time.
 */
export function analysisFreshness(pr: SonarPr | undefined, sha: string, pushedAtMs: number): Freshness {
  if (pr === undefined) return { kind: 'pending', reason: 'no analysis for this pull request yet' };
  const analysedSha = pr.commit?.sha;
  const evidence = analysedSha === undefined ? 'analysis-date' : 'commit-sha';
  if (analysedSha !== undefined && analysedSha.toLowerCase() !== sha.toLowerCase()) {
    return { kind: 'stale', reason: `analysed commit ${analysedSha.slice(0, 8)} is not ${sha.slice(0, 8)}` };
  }
  if (analysedSha === undefined) {
    const analysedAt = pr.analysisDate === undefined ? Number.NaN : Date.parse(pr.analysisDate);
    if (Number.isNaN(analysedAt)) return { kind: 'pending', reason: 'no analysis date yet' };
    if (analysedAt <= pushedAtMs) return { kind: 'stale', reason: 'analysis predates our push' };
  }
  if (pr.status?.qualityGateStatus === undefined) return { kind: 'pending', reason: 'analysis status still pending' };
  return { kind: 'ready', evidence };
}

type WaitResult =
  | { readonly ready: true; readonly evidence: string; readonly polls: number }
  | { readonly ready: false; readonly polls: number };

function log(deps: VerifierDeps, event: string, detail: unknown): void {
  deps.runLog.log({ step: 'verifier', agent: 'verifier', event, detail });
}

async function waitForAnalysis(deps: VerifierDeps, file: string, pr: number, sha: string, pushedAtMs: number): Promise<WaitResult> {
  const deadline = deps.now() + deps.config.verifyTimeoutMs;
  for (let poll = 1; ; poll++) {
    const found = (await deps.sonar.listPullRequests()).find((p) => p.key === String(pr));
    const fresh = analysisFreshness(found, sha, pushedAtMs);
    const why = fresh.kind === 'ready' ? { evidence: fresh.evidence } : { reason: fresh.reason };
    log(deps, 'sonar_wait', { file, pr, poll, state: fresh.kind, ...why });
    if (fresh.kind === 'ready') return { ready: true, evidence: fresh.evidence, polls: poll };
    if (deps.now() >= deadline) return { ready: false, polls: poll };
    await deps.sleep(deps.config.verifyPollMs);
  }
}

export function prTitle(key: string, n: number): string {
  const file = fileOfKey(key);
  const name = file.split('/').pop() ?? file;
  const what = isReserveKey(key) ? `empty-block comment${n === 1 ? '' : 's'}` : `Sonar fix${n === 1 ? '' : 'es'}`;
  return `Night Janitor: ${n} ${what} in ${name}`;
}

export function buildPrBody(entries: readonly QueueEntry[]): string {
  const rows = entries.map(
    (e) => `| ${e.key} | ${e.rule} | ${e.line} | ${(e.commit ?? '').slice(0, 8)} | mvn test passed | ${e.costUsd === undefined ? '–' : `$${e.costUsd.toFixed(2)}`} |`,
  );
  return ['| Issue | Rule | Line | Commit | Test result | Cost |', '|---|---|---|---|---|---|', ...rows].join('\n');
}

/** Refuses to push when any branch commit was not authored by the bot identity. */
export async function assertSafeToPush(deps: VerifierDeps, branch: string): Promise<void> {
  assertForkOnly(deps.config.forkRepo);
  await deps.git.verifyOrigin();
  await deps.git.fetchOrigin();
  const bot = deps.config.gitEmail.toLowerCase();
  const foreign = [...new Set((await deps.push.branchAuthors(branch)).filter((a) => a.toLowerCase() !== bot))];
  log(deps, 'verify_safety', { branch, foreignAuthors: foreign.length });
  if (foreign.length > 0) throw new Error(`branch has commits by other authors: ${foreign.join(', ')}`);
}

async function pushBranch(deps: VerifierDeps, unit: UnitState, branch: string): Promise<{ sha: string; pushedAtMs: number }> {
  const sha = await deps.push.branchSha(branch);
  if ((await deps.push.remoteSha(branch)) === sha) {
    log(deps, 'push_skipped', { branch, sha, reason: 'remote already at this commit' });
    const recorded = unit.pushedSha === sha && unit.pushedAt !== undefined ? Date.parse(unit.pushedAt) : deps.now();
    return { sha, pushedAtMs: recorded };
  }
  await deps.push.push(branch);
  const pushedAtMs = deps.now();
  log(deps, 'push', { branch, sha });
  return { sha, pushedAtMs };
}

async function ensurePr(deps: VerifierDeps, branch: string, file: string, done: readonly QueueEntry[]): Promise<PrRef> {
  const existing = await deps.gh.findOpenPr(branch);
  if (existing !== undefined) {
    log(deps, 'pr_reused', { branch, pr: existing.number });
    return existing;
  }
  const pr = await deps.gh.createDraftPr(branch, prTitle(file, done.length), buildPrBody(done));
  log(deps, 'pr_created', { branch, pr: pr.number, url: pr.url, draft: true });
  return pr;
}

/** Comments only when the verdict text differs from the last one we posted (kept in fixer.json), so re-runs stay quiet. */
async function postVerdict(deps: VerifierDeps, state: FixerState, unit: UnitState, pr: number, body: string): Promise<void> {
  if (unit.lastVerdict === body) {
    log(deps, 'comment_skipped', { pr, reason: 'verdict unchanged since the last comment' });
    return;
  }
  await deps.gh.comment(pr, body);
  unit.lastVerdict = body;
  saveFixerState(deps.config.stateDir, state);
}

/** Follow-up rounds per unit after SonarQube reports new issues on the PR. */
export const MAX_FOLLOW_UP_ROUNDS = 2;

const describeIssue = (i: SonarIssue): string => `${i.rule.replace('java:', '')}@${i.line ?? '?'}`;

/** Tiers a follow-up may fix in: the test tier counts as enabled for test files, as in the night's test phase. */
function followUpTiers(key: string, config: Config): readonly RuleTier[] {
  if (isReserveKey(key)) return reserveTiers();
  return key.startsWith('src/test/') ? buildTiers(true) : config.ruleTiers;
}

/** A new issue the Janitor may fix itself: this unit's file, a rule in an enabled tier, with a line. */
function isFollowUpEligible(issue: SonarIssue, key: string, config: Config): boolean {
  const file = fileOfKey(key);
  if (toRelativePath(issue.component, config.sonarProject) !== file) return false;
  return classify(issue, file, { ruleTiers: followUpTiers(key, config) }, new Set()).class === 'SAFE';
}

/** The Fixer works on the same branch through its own copy of fixer.json; take its changes before saving ours. */
function reloadState(deps: VerifierDeps, state: FixerState, file: string): UnitState {
  const fresh = loadFixerState(deps.config.stateDir, nightKey(new Date(deps.now())));
  for (const k of Object.keys(state)) delete (state as unknown as Record<string, unknown>)[k];
  Object.assign(state, fresh);
  return (state.units[file] ??= { branch: unitBranch(file) });
}

async function judge(
  deps: VerifierDeps,
  state: FixerState,
  firstUnit: UnitState,
  file: string,
  pr: PrRef,
  firstSha: string,
  firstPushedAtMs: number,
  resume?: { readonly rounds: number; readonly fixed: number },
): Promise<VerifyStepOutcome> {
  let unit = firstUnit;
  let sha = firstSha;
  let pushedAtMs = firstPushedAtMs;
  let rounds = resume?.rounds ?? 0;
  let fixed = resume?.fixed ?? 0;
  const branch = unitBranch(file);
  const followUpOn = deps.followUp !== undefined || deps.followUpRouting === true;
  const followUpResult = (outcome: string, remaining: readonly SonarIssue[]): void => {
    if (followUpOn && (rounds > 0 || remaining.length > 0)) {
      log(deps, 'follow_up_result', { file, pr: pr.number, outcome, rounds, fixed, remaining: remaining.map(describeIssue) });
    }
  };
  for (;;) {
    const waited = await waitForAnalysis(deps, file, pr.number, sha, pushedAtMs);
    if (!waited.ready) {
      const reason = `SonarQube analysis of this commit did not finish within ${Math.round(deps.config.verifyTimeoutMs / 60_000)} min`;
      followUpResult('analysis-timeout', []);
      await postVerdict(deps, state, unit, pr.number, `Left as draft: ${reason}.`);
      return { status: 'needs-you', reason, pr: pr.number };
    }
    const gate = await deps.sonar.gateStatus(pr.number);
    const issues = await deps.sonar.newIssues(pr.number);
    log(deps, 'gate_result', { file, pr: pr.number, gate, newIssues: issues.length, evidence: waited.evidence });
    if (gate === 'OK' && issues.length === 0) {
      followUpResult('clean', []);
      await deps.gh.markReady(pr.number);
      await postVerdict(deps, state, unit, pr.number, VERIFIED_COMMENT);
      return { status: 'verified', pr: pr.number };
    }
    const base = `quality gate ${gate}, ${issues.length} new issue(s)`;
    let stop: string | undefined;
    if (!followUpOn || issues.length === 0) stop = 'none';
    else if (issues.some((i) => !isFollowUpEligible(i, file, deps.config))) stop = 'not-in-tier';
    else if (rounds >= MAX_FOLLOW_UP_ROUNDS) stop = 'round-limit';
    if (stop !== undefined) {
      const listing = !followUpOn || issues.length === 0 ? '' : `; remaining: ${issues.map(describeIssue).join(', ')}`;
      const note = stop === 'not-in-tier' ? ' (not fixable by the Janitor)' : stop === 'round-limit' ? ` (after ${rounds} follow-up round(s))` : rounds > 0 ? ` (after ${rounds} follow-up round(s))` : '';
      const reason = `${base}${note}${listing}`;
      followUpResult(stop, issues);
      await postVerdict(deps, state, unit, pr.number, `Left as draft: ${reason}.`);
      return { status: 'needs-you', reason, pr: pr.number };
    }
    rounds++;
    if (rounds === 1) log(deps, 'follow_up_start', { file, pr: pr.number, issues: issues.map(describeIssue) });
    log(deps, 'follow_up_round', { file, pr: pr.number, round: rounds, issues: issues.map(describeIssue) });
    if (deps.followUpRouting === true) {
      // The decision goes back to the graph: queue the issues, remember the round, and let the workflow run the fix step.
      (deps.queueFollowUp ?? (() => undefined))(file, issues);
      unit.followUp = { round: rounds, fixed, base, issues: issues.map(describeIssue), doneBefore: countDone(deps, file) };
      saveFixerState(deps.config.stateDir, state);
      return { status: 'follow-up', round: rounds, issues: unit.followUp.issues, pr: pr.number };
    }
    const result = await (deps.followUp as NonNullable<VerifierDeps['followUp']>)(file, issues);
    unit = reloadState(deps, state, file);
    fixed += result.fixed;
    if (result.fixed === 0) {
      const reason = `${base} (follow-up fixed nothing); remaining: ${issues.map(describeIssue).join(', ')}`;
      followUpResult('no-fix', issues);
      await postVerdict(deps, state, unit, pr.number, `Left as draft: ${reason}.`);
      return { status: 'needs-you', reason, pr: pr.number };
    }
    // New commits: push them and wait for an analysis of exactly this commit (same stale-SHA guard).
    await assertSafeToPush(deps, branch);
    ({ sha, pushedAtMs } = await pushBranch(deps, unit, branch));
    unit.pushedSha = sha;
    unit.pushedAt = new Date(pushedAtMs).toISOString();
    saveFixerState(deps.config.stateDir, state);
  }
}

const countDone = (deps: VerifierDeps, file: string): number =>
  loadQueue(deps.config.stateDir).filter((e) => unitKey(e.file, e.rule) === file && e.status === 'done').length;

/**
 * Back from the unit's follow-up fix step (graph routing). Decides from the state the verify step left in fixer.json:
 * fix step not finished (this step ran twice) -> judge the same round again; nothing fixed -> needs-you; otherwise push
 * the new commits and wait for an analysis of exactly that commit, as the inline loop does.
 */
async function continueFollowUp(deps: VerifierDeps, state: FixerState, unit: UnitState, file: string, fu: FollowUpState): Promise<VerifyStepOutcome> {
  const branch = unitBranch(file);
  const found = await deps.gh.findOpenPr(branch);
  const pr: PrRef | undefined = found ?? (unit.prNumber === undefined ? undefined : { number: unit.prNumber, url: '' });
  if (pr === undefined) throw new Error('follow-up: no pull request found for this unit');
  if (fu.fixRan !== true) {
    const sha = unit.pushedSha ?? (await deps.push.branchSha(branch));
    const at = unit.pushedAt === undefined ? deps.now() : Date.parse(unit.pushedAt);
    return judge(deps, state, unit, file, pr, sha, at, { rounds: fu.round - 1, fixed: fu.fixed });
  }
  const fixedNow = Math.max(0, countDone(deps, file) - fu.doneBefore);
  const fixed = fu.fixed + fixedNow;
  if (fixedNow === 0) {
    const reason = `${fu.base} (follow-up fixed nothing); remaining: ${fu.issues.join(', ')}`;
    log(deps, 'follow_up_result', { file, pr: pr.number, outcome: 'no-fix', rounds: fu.round, fixed, remaining: fu.issues });
    await postVerdict(deps, state, unit, pr.number, `Left as draft: ${reason}.`);
    return { status: 'needs-you', reason, pr: pr.number };
  }
  await assertSafeToPush(deps, branch);
  const pushed = await pushBranch(deps, unit, branch);
  unit.pushedSha = pushed.sha;
  unit.pushedAt = new Date(pushed.pushedAtMs).toISOString();
  saveFixerState(deps.config.stateDir, state);
  return judge(deps, state, unit, file, pr, pushed.sha, pushed.pushedAtMs, { rounds: fu.round, fixed });
}

async function runVerification(deps: VerifierDeps, state: FixerState, file: string, done: readonly QueueEntry[]): Promise<VerifyStepOutcome> {
  const branch = unitBranch(file);
  const unit = (state.units[file] ??= { branch });
  await assertSafeToPush(deps, branch);
  const { sha, pushedAtMs } = await pushBranch(deps, unit, branch);
  unit.pushedSha = sha;
  unit.pushedAt = new Date(pushedAtMs).toISOString();
  saveFixerState(deps.config.stateDir, state);
  const pr = await ensurePr(deps, branch, file, done);
  unit.prNumber = pr.number;
  saveFixerState(deps.config.stateDir, state);
  return judge(deps, state, unit, file, pr, sha, pushedAtMs);
}

/**
 * A verified unit is only skipped while its branch still sits at the commit we pushed. A local rev-parse is the
 * only check (no fetch, push or Sonar call); when the branch or the recorded SHA is unknown it counts as unchanged.
 */
async function hasNewCommits(deps: VerifierDeps, file: string, unit: UnitState): Promise<boolean> {
  if (unit.pushedSha === undefined) return false;
  try {
    return (await deps.push.branchSha(unitBranch(file))) !== unit.pushedSha;
  } catch {
    return false;
  }
}

/** Verify one unit with the follow-up loop inline (`deps.followUp`). Never returns a follow-up request. */
export async function verifyUnit(deps: VerifierDeps, file: string): Promise<VerifyOutcome> {
  const outcome = await verifyUnitStep(deps, file);
  if (outcome.status === 'follow-up') throw new Error('verifyUnit: follow-up requested without graph routing');
  return outcome;
}

/**
 * Verify one unit. Idempotent: a verified unit is skipped; push and PR are reused when already present. With
 * `followUpRouting` it may return a follow-up request instead of a verdict; the workflow then runs the unit's fix step
 * and calls this again, which picks up the round from fixer.json.
 */
export async function verifyUnitStep(deps: VerifierDeps, file: string): Promise<VerifyStepOutcome> {
  const { config } = deps;
  const state = loadFixerState(config.stateDir, nightKey(new Date(deps.now())));
  const unit = (state.units[file] ??= { branch: unitBranch(file) });
  const fu = deps.followUpRouting === true ? unit.followUp : undefined;
  if (fu === undefined && unit.status === 'verified') {
    if (!(await hasNewCommits(deps, file, unit))) return { status: 'verified', ...(unit.prNumber === undefined ? {} : { pr: unit.prNumber }) };
    log(deps, 'verified_unit_new_commits', { file, pushedSha: unit.pushedSha ?? null });
  }
  const done = loadQueue(config.stateDir).filter((e) => unitKey(e.file, e.rule) === file && e.status === 'done');
  let outcome: VerifyStepOutcome;
  if (fu === undefined && done.length === 0) {
    outcome = { status: 'no-commits', reason: 'no done commits in this unit' };
  } else {
    try {
      outcome = fu === undefined ? await runVerification(deps, state, file, done) : await continueFollowUp(deps, state, unit, file, fu);
    } catch (err) {
      outcome = { status: 'needs-you', reason: err instanceof Error ? err.message : String(err) };
    }
  }
  if (outcome.status === 'follow-up') return outcome; // judge saved the round; the unit is not settled yet
  // A follow-up reloads the state object's contents, so take the unit from it again.
  const current = (state.units[file] ??= { branch: unitBranch(file) });
  delete current.followUp;
  current.status = outcome.status;
  if (outcome.reason !== undefined) current.reason = outcome.reason;
  else delete current.reason;
  saveFixerState(config.stateDir, state);
  log(deps, 'unit_verdict', { file, ...outcome });
  return outcome;
}
