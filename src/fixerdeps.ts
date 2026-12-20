import { buildTiers, requireTargetRepo } from './config.js';
import type { Config } from './config.js';
import { runFixer } from './agents/fixer.js';
import type { FixerDeps } from './agents/fixer.js';
import { runScout } from './agents/scout.js';
import { loadQueue } from './agents/scout.js';
import { verifyUnit } from './agents/verifier.js';
import type { SonarPrApi, VerifierDeps } from './agents/verifier.js';
import { loadFixerState, nightKey } from './lib/fixerstate.js';
import { createGit, createPushOps } from './lib/git.js';
import { createGh, createGhIssues } from './lib/github.js';
import { REPORT_LOG_LABEL } from './lib/reportio.js';
import { formatConsole as formatReportConsole, runReporter } from './agents/reporter.js';
import type { ReporterDeps } from './agents/reporter.js';
import { resolve } from 'node:path';
import { mvnTestCommand, nodeExec, toolEnv } from './lib/proc.js';
import type { RunLog } from './lib/runlog.js';
import { SonarClient } from './lib/sonar.js';
import { createTirionRunner } from './lib/tirion.js';
import { countSurefireTests } from './lib/surefire.js';
import { PHASE_PREFIX, planUnits, savePlan } from './plan.js';
import type { NightDeps } from './workflow.js';

/** Real wiring: git and mvn get the parent env minus tokens; Tirion gets the strict allowlist. */
export function createFixerDeps(config: Config, runLog: RunLog): FixerDeps {
  const repo = requireTargetRepo(config);
  const env = toolEnv(process.env);
  const mvn = mvnTestCommand();
  return {
    config,
    runLog,
    git: createGit(nodeExec, repo, env, 'origin/main', { name: config.gitName, email: config.gitEmail }),
    tirion: createTirionRunner(config),
    verify: (worktree) => nodeExec(mvn.command, mvn.args, { cwd: worktree, timeoutMs: config.mvnTimeoutMs, env }),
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
  const gitEnv = toolEnv(process.env);
  const ghEnv = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && e[0] !== 'SONAR_TOKEN'));
  return {
    config,
    runLog,
    git: createGit(nodeExec, repo, gitEnv, 'origin/main', { name: config.gitName, email: config.gitEmail }),
    push: createPushOps(nodeExec, repo, gitEnv),
    gh: createGh(nodeExec, repo, ghEnv, config.forkRepo),
    sonar: sonarPrApi(sonar, config.sonarProject),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}

function reportNight(config: Config, runLog: RunLog): (night: string) => Promise<void> {
  return async (night) => {
    const result = await runReporter(createReporterDeps(config, runLog, { intro: true, issue: true }), night);
    console.log(formatReportConsole(result));
  };
}

/**
 * Reporter wiring. The intro runs Tirion with --access manual (rooted in the runs folder, so it has nothing to
 * edit); gh never sees SONAR_TOKEN and always targets the fork explicitly.
 */
export function createReporterDeps(config: Config, runLog: RunLog, opts: { intro: boolean; issue: boolean }): ReporterDeps {
  const ghEnv = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && e[0] !== 'SONAR_TOKEN'));
  const tirion = createTirionRunner(config);
  return {
    config,
    runLog,
    ...(opts.intro ? { intro: (prompt: string, access: 'manual' | 'workspace') => tirion(resolve(config.runsDir), prompt, { access }) } : {}),
    ...(opts.issue ? { issues: createGhIssues(nodeExec, process.cwd(), ghEnv, config.forkRepo) } : {}),
  };
}

export function createNightDeps(config: Config, runLog: RunLog, label: string = REPORT_LOG_LABEL): NightDeps {
  const sonar = requireSonar(config);
  const fixer = createFixerDeps(config, runLog);
  const verifier = createVerifierDeps(config, runLog, sonar);
  return {
    config,
    runLog,
    async scoutAndPlan(phase) {
      // The test phase runs the Scout again with the test tier switched on, whatever ENABLE_TEST_TIER says.
      const scoutConfig = phase === 'test' ? { ...config, ruleTiers: buildTiers(true) } : config;
      const result = await runScout(scoutConfig, { runLog, fetchIssues: () => sonar.fetchAllOpenIssues(config.sonarProject) });
      const state = loadFixerState(config.stateDir, nightKey(new Date()));
      const plan = planUnits(loadQueue(config.stateDir), state.units, PHASE_PREFIX[phase]);
      savePlan(config.stateDir, plan, phase);
      runLog.log({ step: 'scout', agent: 'scout', event: 'plan_saved', detail: { phase, units: plan.units.length } });
      return { queued: result.queue.length, units: plan.units.length };
    },
    async fixUnit(file) {
      const s = await runFixer(fixer, { file });
      return { done: s.done, alreadyResolved: s.alreadyResolved, refused: s.refused, stoppedBy: s.stoppedBy ?? null };
    },
    async verifyUnit(file) {
      const o = await verifyUnit(verifier, file);
      return { status: o.status, reason: o.reason ?? null, pr: o.pr ?? null };
    },
    // A rehearsal (any other label) has no report: it would overwrite the official night's file and issue.
    ...(label === REPORT_LOG_LABEL ? { report: reportNight(config, runLog) } : {}),
  };
}
