import { assertForkOnly } from '../config.js';
import type { Config } from '../config.js';
import { loadFixerState, nightKey, saveFixerState } from '../lib/fixerstate.js';
import type { FixerState, UnitState, UnitStatus } from '../lib/fixerstate.js';
import { unitSlug } from '../lib/git.js';
import type { GitOps, PushOps } from '../lib/git.js';
import type { GhOps, PrRef } from '../lib/github.js';
import type { RunLog } from '../lib/runlog.js';
import type { SonarIssue, SonarPr } from '../lib/sonar.js';
import { loadQueue } from './scout.js';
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

export function prTitle(file: string, n: number): string {
  const name = file.split('/').pop() ?? file;
  return `Night Janitor: ${n} Sonar fix${n === 1 ? '' : 'es'} in ${name}`;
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

async function judge(
  deps: VerifierDeps,
  state: FixerState,
  unit: UnitState,
  file: string,
  pr: PrRef,
  sha: string,
  pushedAtMs: number,
): Promise<VerifyOutcome> {
  const waited = await waitForAnalysis(deps, file, pr.number, sha, pushedAtMs);
  if (!waited.ready) {
    const reason = `SonarQube analysis of this commit did not finish within ${Math.round(deps.config.verifyTimeoutMs / 60_000)} min`;
    await postVerdict(deps, state, unit, pr.number, `Left as draft: ${reason}.`);
    return { status: 'needs-you', reason, pr: pr.number };
  }
  const gate = await deps.sonar.gateStatus(pr.number);
  const issues = await deps.sonar.newIssues(pr.number);
  log(deps, 'gate_result', { file, pr: pr.number, gate, newIssues: issues.length, evidence: waited.evidence });
  if (gate === 'OK' && issues.length === 0) {
    await deps.gh.markReady(pr.number);
    await postVerdict(deps, state, unit, pr.number, VERIFIED_COMMENT);
    return { status: 'verified', pr: pr.number };
  }
  const reason = `quality gate ${gate}, ${issues.length} new issue(s)`;
  await postVerdict(deps, state, unit, pr.number, `Left as draft: ${reason}.`);
  return { status: 'needs-you', reason, pr: pr.number };
}

async function runVerification(deps: VerifierDeps, state: FixerState, file: string, done: readonly QueueEntry[]): Promise<VerifyOutcome> {
  const branch = `janitor/${unitSlug(file)}`;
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

/** Verify one unit. Idempotent: a verified unit is skipped; push and PR are reused when already present. */
export async function verifyUnit(deps: VerifierDeps, file: string): Promise<VerifyOutcome> {
  const { config } = deps;
  const state = loadFixerState(config.stateDir, nightKey(new Date(deps.now())));
  const unit = (state.units[file] ??= { branch: `janitor/${unitSlug(file)}` });
  if (unit.status === 'verified') return { status: 'verified', ...(unit.prNumber === undefined ? {} : { pr: unit.prNumber }) };
  const done = loadQueue(config.stateDir).filter((e) => e.file === file && e.status === 'done');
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
  unit.status = outcome.status;
  if (outcome.reason !== undefined) unit.reason = outcome.reason;
  else delete unit.reason;
  saveFixerState(config.stateDir, state);
  log(deps, 'unit_verdict', { file, ...outcome });
  return outcome;
}
