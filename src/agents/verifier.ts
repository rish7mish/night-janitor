import { assertForkOnly, buildTiers, reserveTiers } from '../config.js';
import type { Config, RuleTier } from '../config.js';
import { loadFixerState, nightKey, saveFixerState } from '../lib/fixerstate.js';
import type { FixerState, UnitState, UnitStatus } from '../lib/fixerstate.js';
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
}

export interface VerifyOutcome {
  readonly status: UnitStatus;
  readonly reason?: string;
  readonly pr?: number;
}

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
): Promise<VerifyOutcome> {
  let unit = firstUnit;
  let sha = firstSha;
  let pushedAtMs = firstPushedAtMs;
  let rounds = 0;
  let fixed = 0;
  const branch = unitBranch(file);
  const followUpResult = (outcome: string, remaining: readonly SonarIssue[]): void => {
    if (deps.followUp !== undefined && (rounds > 0 || remaining.length > 0)) {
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
    if (deps.followUp === undefined || issues.length === 0) stop = 'none';
    else if (issues.some((i) => !isFollowUpEligible(i, file, deps.config))) stop = 'not-in-tier';
    else if (rounds >= MAX_FOLLOW_UP_ROUNDS) stop = 'round-limit';
    if (stop !== undefined) {
      const listing = deps.followUp === undefined || issues.length === 0 ? '' : `; remaining: ${issues.map(describeIssue).join(', ')}`;
      const note = stop === 'not-in-tier' ? ' (not fixable by the Janitor)' : stop === 'round-limit' ? ` (after ${rounds} follow-up round(s))` : rounds > 0 ? ` (after ${rounds} follow-up round(s))` : '';
      const reason = `${base}${note}${listing}`;
      followUpResult(stop, issues);
      await postVerdict(deps, state, unit, pr.number, `Left as draft: ${reason}.`);
      return { status: 'needs-you', reason, pr: pr.number };
    }
    rounds++;
    if (rounds === 1) log(deps, 'follow_up_start', { file, pr: pr.number, issues: issues.map(describeIssue) });
    log(deps, 'follow_up_round', { file, pr: pr.number, round: rounds, issues: issues.map(describeIssue) });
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

async function runVerification(deps: VerifierDeps, state: FixerState, file: string, done: readonly QueueEntry[]): Promise<VerifyOutcome> {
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

/** Verify one unit. Idempotent: a verified unit is skipped; push and PR are reused when already present. */
export async function verifyUnit(deps: VerifierDeps, file: string): Promise<VerifyOutcome> {
  const { config } = deps;
  const state = loadFixerState(config.stateDir, nightKey(new Date(deps.now())));
  const unit = (state.units[file] ??= { branch: unitBranch(file) });
  if (unit.status === 'verified') {
    if (!(await hasNewCommits(deps, file, unit))) return { status: 'verified', ...(unit.prNumber === undefined ? {} : { pr: unit.prNumber }) };
    log(deps, 'verified_unit_new_commits', { file, pushedSha: unit.pushedSha ?? null });
  }
  const done = loadQueue(config.stateDir).filter((e) => unitKey(e.file, e.rule) === file && e.status === 'done');
  let outcome: VerifyOutcome;
  if (done.length === 0) {
    outcome = { status: 'no-commits', reason: 'no done commits in this unit' };
  } else {
    try {
      outcome = await runVerification(deps, state, file, done);
    } catch (err) {
      outcome = { status: 'needs-you', reason: err instanceof Error ? err.message : String(err) };
    }
  }
  // A follow-up reloads the state object's contents, so take the unit from it again.
  const current = (state.units[file] ??= { branch: unitBranch(file) });
  current.status = outcome.status;
  if (outcome.reason !== undefined) current.reason = outcome.reason;
  else delete current.reason;
  saveFixerState(config.stateDir, state);
  log(deps, 'unit_verdict', { file, ...outcome });
  return outcome;
}
