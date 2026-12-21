import { buildTiers, requireTargetRepo, reserveTiers } from './config.js';
import { RESERVE_RULES } from './agents/diffguard.js';
import type { Config } from './config.js';
import { runFixer } from './agents/fixer.js';
import type { FixerDeps } from './agents/fixer.js';
import { runScout } from './agents/scout.js';
import { buildQueue, loadQueue, mergeQueue, saveQueue } from './agents/scout.js';
import { verifyUnitStep } from './agents/verifier.js';
import type { SonarPrApi, VerifierDeps } from './agents/verifier.js';
import { loadFixerState, nightKey, saveFixerState } from './lib/fixerstate.js';
import { createGit, createPushOps, fileOfKey } from './lib/git.js';
import { createGh, createGhIssues } from './lib/github.js';
import { REPORT_LOG_LABEL } from './lib/reportio.js';
import { formatConsole as formatReportConsole, runReporter } from './agents/reporter.js';
import type { ReporterDeps } from './agents/reporter.js';
import { resolve } from 'node:path';
import { childPath, resolveCmdExe, resolveTool, withPath } from './lib/bins.js';
import { cleanTarget, freeDiskGb } from './lib/disk.js';
import { mvnTestCommand, nodeExec, toolEnv } from './lib/proc.js';
import type { RunLog } from './lib/runlog.js';
import { SonarClient } from './lib/sonar.js';
import type { SonarIssue } from './lib/sonar.js';
import { createTirionRunner } from './lib/tirion.js';
import { countSurefireTests } from './lib/surefire.js';
import { PHASE_PREFIX, planUnits, savePlan } from './plan.js';
import type { Phase } from './plan.js';
import type { NightDeps, StepOutput } from './workflow.js';

/** The parent env minus tokens, with PATH rebuilt from the given resolved programs only. */
function toolEnvFor(binaries: readonly string[], java = false): Record<string, string> {
  return withPath(toolEnv(process.env), childPath({ binaries, java }));
}

/** Same, for gh: keeps its own login (GH_TOKEN etc.) but never SONAR_TOKEN. */
function ghEnvFor(binaries: readonly string[]): Record<string, string> {
  const parent = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && e[0] !== 'SONAR_TOKEN'));
  return withPath(parent, childPath({ binaries }));
}

/**
 * Real wiring: every program is resolved to an absolute path now (fails fast if missing). git and mvn get the
 * parent env minus tokens, Tirion the strict allowlist; none of them inherits the parent PATH.
 */
export function createFixerDeps(config: Config, runLog: RunLog): FixerDeps {
  const repo = requireTargetRepo(config);
  const gitBin = resolveTool('git', config);
  const mvnBin = resolveTool('mvn', config);
  const tirionBin = resolveTool('tirion', config);
  const cmdExe = process.platform === 'win32' ? resolveCmdExe() : undefined;
  const gitEnv = toolEnvFor([gitBin]);
  const mvnEnv = toolEnvFor([mvnBin], true);
  const mvn = mvnTestCommand(mvnBin, cmdExe);
  const mvnOnline = mvnTestCommand(mvnBin, cmdExe, process.platform, false);
  return {
    config,
    runLog,
    git: createGit(nodeExec, repo, gitEnv, 'origin/main', { name: config.gitName, email: config.gitEmail }, gitBin),
    tirion: createTirionRunner({ ...config, tirionBin }, process.env, childPath({ binaries: [tirionBin, gitBin] })),
    verify: (worktree) => nodeExec(mvn.command, mvn.args, { cwd: worktree, timeoutMs: config.mvnTimeoutMs, env: mvnEnv, verbatim: true }),
    verifyOnline: (worktree) => nodeExec(mvnOnline.command, mvnOnline.args, { cwd: worktree, timeoutMs: config.mvnTimeoutMs, env: mvnEnv, verbatim: true }),
    testCount: async (worktree, sinceMs) => countSurefireTests(worktree, sinceMs),
  };
}

export function requireSonar(config: Config): SonarClient {
  if (config.sonarToken === '') throw new Error('SONAR_TOKEN is not set (put it in .env)');
  return new SonarClient({ baseUrl: config.sonarBaseUrl, token: config.sonarToken });
}

function sonarPrApi(client: SonarClient, project: string): SonarPrApi {
  return {
    listPullRequests: () => client.listPullRequests(project),
    gateStatus: (pr) => client.pullRequestGate(project, pr),
    newIssues: (pr) => client.fetchOpenPrIssues(project, pr),
  };
}

/** Verifier wiring. git and gh never see SONAR_TOKEN; gh keeps its own login (GH_TOKEN etc.) from the parent env. */
export function createVerifierDeps(config: Config, runLog: RunLog, sonar: SonarClient): VerifierDeps {
  const repo = requireTargetRepo(config);
  const gitBin = resolveTool('git', config);
  const ghBin = resolveTool('gh', config);
  const gitEnv = toolEnvFor([gitBin]);
  const ghEnv = ghEnvFor([ghBin, gitBin]);
  return {
    config,
    runLog,
    git: createGit(nodeExec, repo, gitEnv, 'origin/main', { name: config.gitName, email: config.gitEmail }, gitBin),
    push: createPushOps(nodeExec, repo, gitEnv, 'origin/main', gitBin),
    gh: createGh(nodeExec, repo, ghEnv, config.forkRepo, ghBin),
    sonar: sonarPrApi(sonar, config.sonarProject),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}

/** The Reporter's programs are resolved at startup (not at dawn), so a missing gh or tirion fails the night before it begins. */
function reportNight(config: Config, runLog: RunLog): (night: string) => Promise<void> {
  const deps = createReporterDeps(config, runLog, { intro: true, issue: true });
  return async (night) => {
    const result = await runReporter(deps, night);
    console.log(formatReportConsole(result));
  };
}

/**
 * Reporter wiring. The intro runs Tirion with --access manual (rooted in the runs folder, so it has nothing to
 * edit); gh never sees SONAR_TOKEN and always targets the fork explicitly.
 */
export function createReporterDeps(config: Config, runLog: RunLog, opts: { intro: boolean; issue: boolean }): ReporterDeps {
  let intro: ReporterDeps['intro'];
  if (opts.intro) {
    const tirionBin = resolveTool('tirion', config);
    const tirion = createTirionRunner({ ...config, tirionBin }, process.env, childPath({ binaries: [tirionBin] }));
    intro = (prompt, access) => tirion(resolve(config.runsDir), prompt, { access });
  }
  let issues: ReporterDeps['issues'];
  if (opts.issue) {
    const ghBin = resolveTool('gh', config);
    const gitBin = resolveTool('git', config);
    issues = createGhIssues(nodeExec, process.cwd(), ghEnvFor([ghBin, gitBin]), config.forkRepo, ghBin);
  }
  return {
    config,
    runLog,
    ...(intro === undefined ? {} : { intro }),
    ...(issues === undefined ? {} : { issues }),
  };
}

/**
 * Preflight: `mvn test` once on a clean detached origin/main worktree. Throws (with the tail of mvn's output)
 * when it fails, so the night aborts before any Tirion call.
 */
async function preflightMvn(config: Config, fixer: FixerDeps, runLog: RunLog): Promise<void> {
  const repo = requireTargetRepo(config);
  const gitBin = resolveTool('git', config);
  const env = toolEnvFor([gitBin]);
  const git = async (args: string[]): Promise<void> => {
    const r = await nodeExec(gitBin, args, { cwd: repo, timeoutMs: 120_000, env });
    if (r.exitCode !== 0) throw new Error(`preflight: git ${args[0] ?? ''} failed: ${r.stderr.trim().slice(0, 300)}`);
  };
  const wt = resolve(config.worktreesDir, '_preflight');
  await fixer.git.verifyOrigin();
  await fixer.git.fetchOrigin();
  await nodeExec(gitBin, ['worktree', 'remove', '--force', wt], { cwd: repo, timeoutMs: 60_000, env });
  await git(['worktree', 'prune']);
  await git(['worktree', 'add', '--detach', wt, fixer.git.baseRef]);
  try {
    const started = Date.now();
    const v = await (fixer.verifyOnline ?? fixer.verify)(wt);
    const ok = v.exitCode === 0 && !v.timedOut;
    const output = `${v.stdout}\n${v.stderr}`.trim().slice(-2000);
    runLog.log({ step: 'night', agent: 'workflow', event: 'preflight', detail: { ok, freeDiskGb: freeDiskGb(repo) ?? null, exitCode: v.exitCode, timedOut: v.timedOut, durationMs: Date.now() - started, ...(ok ? {} : { output }) } });
    if (!ok) throw new Error(`preflight: mvn test fails on a clean ${fixer.git.baseRef} worktree (exit ${v.exitCode}):\n${output}`);
  } finally {
    await nodeExec(gitBin, ['worktree', 'remove', '--force', wt], { cwd: repo, timeoutMs: 60_000, env });
  }
}

/** A follow-up only adds entries: the empty scope keeps every other pending entry untouched. */
export function queueFollowUpIssues(stateDir: string, unit: string, issues: readonly SonarIssue[]): void {
  const fresh = buildQueue(issues.map((issue) => ({ issue, file: fileOfKey(unit), decision: { class: 'SAFE' as const, reason: 'follow-up on SonarQube PR feedback' } })));
  saveQueue(stateDir, mergeQueue(loadQueue(stateDir), fresh, () => false));
}

export function createNightDeps(config: Config, runLog: RunLog, label: string = REPORT_LOG_LABEL, phases?: readonly Phase[]): NightDeps {
  const sonar = requireSonar(config);
  const fixer = createFixerDeps(config, runLog);
  const verifier: VerifierDeps = {
    ...createVerifierDeps(config, runLog, sonar),
    // Sonar feedback is routed through the workflow graph: the verify step queues the PR's new issues as pending
    // entries and goes back to the unit's fix step, which works them on the unit's branch.
    followUpRouting: true,
    queueFollowUp: (file, issues) => queueFollowUpIssues(config.stateDir, file, issues),
  };
  return {
    config,
    runLog,
    ...(phases === undefined ? {} : { phases }),
    preflight: () => preflightMvn(config, fixer, runLog),
    async scoutAndPlan(phase) {
      // The test phase scouts with the test tier switched on, whatever ENABLE_TEST_TIER says; the reserve phase
      // scouts only the empty-block rules (S108, S1186). Its pass drops pending entries of other rules from the queue.
      const tiers = phase === 'test' ? buildTiers(true) : phase === 'reserve' ? reserveTiers() : config.ruleTiers;
      const scoutConfig = { ...config, ruleTiers: tiers };
      const result = await runScout(scoutConfig, { runLog, fetchIssues: () => sonar.fetchAllOpenIssues(config.sonarProject) });
      const state = loadFixerState(config.stateDir, nightKey(new Date()));
      const plan = planUnits(
        loadQueue(config.stateDir),
        state.units,
        PHASE_PREFIX[phase],
        // Reserve units have their own key, branch and verdict, independent of the file's main or test unit.
        phase === 'reserve' ? { rules: RESERVE_RULES } : {},
      );
      savePlan(config.stateDir, plan, phase);
      runLog.log({ step: 'scout', agent: 'scout', event: 'plan_saved', detail: { phase, units: plan.units.length } });
      return { queued: result.queue.length, units: plan.units.length };
    },
    async fixUnit(file) {
      const s = await runFixer(fixer, { file });
      // In a follow-up round, tell the verify step this round's fix has finished (it counts the fixes from the queue).
      const state = loadFixerState(config.stateDir, nightKey(new Date()));
      const fu = state.units[file]?.followUp;
      if (fu !== undefined) {
        fu.fixRan = true;
        saveFixerState(config.stateDir, state);
      }
      return { done: s.done, alreadyResolved: s.alreadyResolved, refused: s.refused, stoppedBy: s.stoppedBy ?? null };
    },
    async verifyUnit(file) {
      const o = await verifyUnitStep(verifier, file);
      if (o.status === 'follow-up') {
        const request: StepOutput = { status: 'follow-up', followUp: true, round: o.round, issues: o.issues.join(', '), pr: o.pr };
        return request;
      }
      cleanTarget(config.worktreesDir, file); // the verdict is saved: free the build output
      return { status: o.status, reason: o.reason ?? null, pr: o.pr ?? null };
    },
    // A rehearsal (any other label) has no report: it would overwrite the official night's file and issue.
    ...(label === REPORT_LOG_LABEL ? { report: reportNight(config, runLog) } : {}),
  };
}
