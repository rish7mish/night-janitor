/**
 * Omega workflow wiring (pattern from cookbook 39, crash-safe checkpoints).
 *
 * Two workflows:
 *  - scout: one tool step that fetches and classifies issues, merges the queue and writes state/plan.json.
 *  - units: a generated linear graph with one fix step and one verify step per file unit. Omega
 *    checkpoints after each superstep, so a kill resumes at the interrupted unit. The Reporter is not a
 *    graph node: runNight calls it once, after every phase, whatever the outcome.
 *   
 *    The graph is always built from the frozen plan.json, never from the live queue, because Omega
 *    refuses to resume under a different graph.
 *
 * Omega re-runs the interrupted step on resume, so every step is idempotent: the Scout merges by issue
 * key, the Fixer resets its worktree to the last recorded commit, the Verifier reuses pushes and PRs.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentWorkflowCheckpoint, AgentWorkflowEdge, AgentWorkflowStreamEvent, JsonObject } from '@future-agi/omega-core';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  FileOmegaDurableTaskJournalStore,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
} from '@future-agi/omega-core';
import type { Config } from './config.js';
import { stopReason } from './agents/fixer.js';
import { MAX_FOLLOW_UP_ROUNDS } from './agents/verifier.js';
import { loadFixerState, nightKey, saveFixerState } from './lib/fixerstate.js';
import type { RunLog } from './lib/runlog.js';
import { nextClockAfter } from './lib/window.js';
import { loadPlan, remainingPlan, savePlan } from './plan.js';
import type { Phase, Plan } from './plan.js';

export type StepOutput = Record<string, string | number | boolean | null>;

export interface UnitsDeps {
  readonly config: Config;
  readonly runLog: RunLog;
  fixUnit(file: string): Promise<StepOutput>;
  verifyUnit(file: string): Promise<StepOutput>;
  /** Clock for the time window; tests inject one. */
  readonly now?: () => Date;
  /** Sleep between Scout retries; tests inject an instant one. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface NightDeps extends UnitsDeps {
  /** Runs the Scout (test tier enabled for phase 'test'), merges the queue and writes plan.json / plan-test.json. */
  scoutAndPlan(phase: Phase): Promise<StepOutput>;
  /**
   * Writes and publishes the morning report for a night key. Absent for rehearsals (a label other than
   * "night"), which must never overwrite the official night's report.
   */
  report?(night: string): Promise<void>;
  /** Phases to run, in order (default: main, test, reserve). */
  readonly phases?: readonly Phase[];
  /** Throws when the build is broken before any fix is tried (mvn on a clean origin/main); aborts the night. */
  preflight?(): Promise<void>;
}

/**
 * Omega fails a run past `maxSupersteps`; a graph needs input + 2 steps per unit + output, plus a margin for resumes,
 * plus 2 more steps (fix, verify) for each follow-up round a unit may take.
 */
export function maxSuperstepsFor(units: number): number {
  return (2 + 2 * MAX_FOLLOW_UP_ROUNDS) * units + 20;
}

interface RunStatus {
  readonly status: string;
}

type Runner = Pick<AgentWorkflowRunner, 'run' | 'resume'>;
type Step = ReturnType<typeof inputStep>;

const LOGGED_EVENTS: Readonly<Record<string, string>> = {
  'workflow.step.started': 'omega_step_started',
  'workflow.step.finished': 'omega_step_finished',
  'workflow.step.failed': 'omega_step_failed',
  'workflow.step.retrying': 'omega_step_retrying',
  'workflow.failed': 'omega_workflow_failed',
};

function fileArg(input: unknown): string {
  const file = typeof input === 'object' && input !== null ? (input as Record<string, unknown>)['file'] : undefined;
  if (typeof file !== 'string') throw new Error('step is missing its file argument');
  return file;
}

function unitTool(name: string, description: string, run: (file: string) => Promise<JsonObject>, returnsCommand = false) {
  // Idempotent: a step that crashed half-way (journal record "started") may run again on resume; a completed one is replayed.
  return tool({
    name,
    description,
    inputSchema: { file: 'string' },
    annotations: { idempotent: true },
    ...(returnsCommand ? { returnsCommand: true as const } : {}),
    execute: async (input) => run(fileArg(input)),
  });
}

export function buildScoutWorkflow() {
  return defineWorkflow({
    id: 'night-janitor-scout',
    name: 'Night Janitor: Scout',
    steps: [inputStep(), toolStep('scout', 'scout', { arguments: { project: 'sonar' } }), outputStep('final', { inputFrom: 'nodes.scout.content' })],
  }).workflow;
}

/**
 * One fix step and one verify step per unit, in plan order. Each verify step has a bounded loop edge back to its own fix
 * step: the verify tool returns a command (`goto: fix_<slug>`) when SonarQube reports new fixable issues, and the loop
 * allows the first pass plus MAX_FOLLOW_UP_ROUNDS more. Without a command the loop ends and the next unit follows.
 */
export function buildUnitsWorkflow(plan: Plan, phase: Phase = 'main') {
  const steps: Step[] = [inputStep()];
  const edges: AgentWorkflowEdge[] = [];
  let previous = 'input';
  plan.units.forEach((u, i) => {
    const fix = `fix_${u.slug}`;
    const verify = `verify_${u.slug}`;
    steps.push(toolStep(fix, 'fix_unit', { arguments: { file: u.file } }));
    steps.push(toolStep(verify, 'verify_unit', { arguments: { file: u.file } }));
    edges.push(workflowEdge(previous, fix, { id: `in${i}` }), workflowEdge(fix, verify, { id: `fv${i}` }));
    edges.push({ ...workflowEdge(verify, fix, { id: `loop${i}` }), loop: { until: { path: 'output.followUp', exists: false }, maxPasses: MAX_FOLLOW_UP_ROUNDS + 1 } });
    previous = verify;
  });
  steps.push(outputStep('final', { inputFrom: `nodes.${previous}.content` }));
  edges.push(workflowEdge(previous, 'final', { id: 'out' }));
  const id = phase === 'main' ? 'night-janitor-units' : `night-janitor-units-${phase}`;
  return defineWorkflow({ id, name: `Night Janitor: fix and verify each file unit (${phase})`, steps, edges }).workflow;
}

const ckptFile = (config: Config, phase: Phase): string =>
  join(config.stateDir, phase === 'main' ? 'checkpoint.json' : `checkpoint-${phase}.json`);

const journalBase = (phase: Phase): string => (phase === 'main' ? 'tool-journal' : `tool-journal-${phase}`);

/** Durable per-phase tool journal: a resumed run replays completed tool steps instead of running them again. */
function phaseJournal(config: Config, phase: Phase) {
  return { store: new FileOmegaDurableTaskJournalStore(join(config.stateDir, `${journalBase(phase)}.jsonl`)), runId: `night-janitor-${phase}` };
}

/** Removes a phase's journal file and any sidecar (lock) files. */
function clearJournal(config: Config, phase: Phase): void {
  if (!existsSync(config.stateDir)) return;
  const base = journalBase(phase);
  for (const f of readdirSync(config.stateDir)) {
    if (f === `${base}.jsonl` || f.startsWith(`${base}.jsonl.`)) rmSync(join(config.stateDir, f), { recursive: true, force: true });
  }
}

const nowOf = (deps: UnitsDeps): Date => (deps.now ?? (() => new Date()))();

/**
 * When the night stops starting new units. Fixed on the first call of the night and kept in fixer.json,
 * so a resume after the window closed stays closed.
 */
export function windowDeadline(deps: UnitsDeps): Date {
  const { config } = deps;
  const now = nowOf(deps);
  const state = loadFixerState(config.stateDir, nightKey(now));
  if (state.windowEnd === undefined) {
    state.windowEnd = nextClockAfter(now, config.lastUnitStart).toISOString();
    saveFixerState(config.stateDir, state);
  }
  return new Date(state.windowEnd);
}

/** Saves each Omega checkpoint atomically and mirrors Omega's events into the run log. */
function eventHandler(deps: UnitsDeps, saveCheckpoints: boolean, phase: Phase) {
  const path = ckptFile(deps.config, phase);
  return (event: AgentWorkflowStreamEvent): void => {
    if (event.kind === 'workflow.checkpointed' && event.checkpoint !== undefined) {
      if (saveCheckpoints) {
        writeFileSync(`${path}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
        renameSync(`${path}.tmp`, path);
      }
      const c = event.checkpoint;
      const detail = { superstep: c.superstep, completed: c.completedNodeIds, next: c.nextNodeIds };
      deps.runLog.log({ step: 'omega', agent: 'workflow', event: 'omega_checkpoint', detail });
      return;
    }
    const name = LOGGED_EVENTS[event.kind];
    if (name !== undefined) {
      const detail = { node: event.nodeId ?? null, attempt: event.attempt ?? null, error: event.error ?? null };
      deps.runLog.log({ step: 'omega', agent: 'workflow', event: name, detail });
    }
  };
}

/** Run logs that already hold a "stopped" event, so the night logs only one. */
const stopLogged = new WeakSet<RunLog>();

/**
 * After the window closes the graph still runs to its end, but every step of a unit that was not
 * started is skipped; a unit that already started is finished, including its verify step.
 */
function unitsRunner(deps: UnitsDeps, phase: Phase, plan: Plan | undefined): Runner {
  const units = plan?.units.length ?? 0;
  const slugs = new Map((plan?.units ?? []).map((u) => [u.file, u.slug]));
  /** Units whose verify step sent them back to fix in this process; fixerstate.ts holds the same fact across a restart. */
  const inFollowUp = new Set<string>();
  const deadline = windowDeadline(deps);
  const closed = (): boolean => nowOf(deps).getTime() >= deadline.getTime();
  const fixedHere = new Set<string>();
  let announced = false;
  /** Set once a Fixer call reports a stop (STOP file, cost cap, infra errors): units never started are left untouched. */
  let stopped = false;
  const skip = (step: string, file: string, reason: 'window_closed' | 'stopped'): StepOutput => {
    const detail = { phase, step, file, deadline: deadline.toISOString() };
    if (reason === 'window_closed' && !announced) {
      announced = true;
      deps.runLog.log({ step: 'night', agent: 'workflow', event: 'window_closed', detail });
    }
    deps.runLog.log({ step: 'night', agent: 'workflow', event: 'unit_skipped', detail: { ...detail, reason } });
    return { skipped: reason };
  };
  const skipReason = (): 'window_closed' | 'stopped' | undefined => (stopped ? 'stopped' : closed() ? 'window_closed' : undefined);
  const fix = async (file: string): Promise<StepOutput> => {
    // A follow-up round finishes a unit that already started, so the window and a stop do not skip it (as verify).
    const followUp = inFollowUp.has(file) || loadFixerState(deps.config.stateDir, nightKey(nowOf(deps))).units[file]?.followUp !== undefined;
    const why = skipReason();
    if (why !== undefined && !followUp) return skip('fix', file, why);
    const out = await deps.fixUnit(file);
    if (out['stoppedBy'] !== undefined && out['stoppedBy'] !== null) {
      stopped = true;
      stopLogged.add(deps.runLog); // the Fixer already logged its one "stopped" event
    } else {
      fixedHere.add(file);
    }
    return out;
  };
  const verify = async (file: string): Promise<JsonObject> => {
    const why = skipReason();
    if (why !== undefined && !fixedHere.has(file) && !loadFixerState(deps.config.stateDir, nightKey(nowOf(deps))).startedUnits.includes(file)) {
      return skip('verify', file, why);
    }
    const out = await deps.verifyUnit(file);
    if (out['followUp'] !== true) return out;
    // SonarQube found new fixable issues: route back to this unit's fix step (a bounded loop edge of the graph).
    const round = typeof out['round'] === 'number' ? out['round'] : 0;
    const slug = slugs.get(file);
    if (slug === undefined || round < 1 || round > MAX_FOLLOW_UP_ROUNDS) {
      return { status: 'needs-you', reason: `follow-up round ${round} cannot be routed`, pr: out['pr'] ?? null };
    }
    inFollowUp.add(file);
    return { omegaCommand: { goto: `fix_${slug}`, update: { followUp: true, round, issues: String(out['issues'] ?? '') } } };
  };
  const tools = new ToolRegistry();
  tools.register(unitTool('fix_unit', 'Fix one file unit: Tirion fixes, mvn verifies, commits locally', fix));
  tools.register(unitTool('verify_unit', 'Push the unit branch, open a draft PR, wait for SonarQube; may route back to the fix step', verify, true));
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  return new AgentWorkflowRunner({ runtime, agents: [], maxSupersteps: maxSuperstepsFor(units), journal: phaseJournal(deps.config, phase), onEvent: eventHandler(deps, true, phase) });
}

async function freshRun(deps: UnitsDeps, runner: Runner, plan: Plan, phase: Phase): Promise<RunStatus> {
  deps.runLog.log({ step: 'night', agent: 'workflow', event: 'omega_run_fresh', detail: { phase, units: plan.units.length } });
  return runner.run(buildUnitsWorkflow(plan, phase), { input: { job: 'night', phase } });
}

/** Resume from the saved checkpoint; if Omega refuses, rebuild a fresh graph from the unsettled units. */
async function resumeRun(deps: UnitsDeps, runner: Runner, plan: Plan, phase: Phase): Promise<RunStatus> {
  const path = ckptFile(deps.config, phase);
  const { checkpoint } = JSON.parse(readFileSync(path, 'utf8')) as { checkpoint: AgentWorkflowCheckpoint };
  deps.runLog.log({
    step: 'night',
    agent: 'workflow',
    event: 'omega_resume',
    detail: { message: `RESUME from superstep=${checkpoint.superstep}`, phase, superstep: checkpoint.superstep, next: checkpoint.nextNodeIds },
  });
  try {
    return await runner.resume(buildUnitsWorkflow(plan, phase), { input: checkpoint.state['input'] ?? null }, { checkpoint });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    deps.runLog.log({ step: 'night', agent: 'workflow', event: 'omega_resume_refused', detail: { phase, reason } });
    rmSync(path, { force: true });
    clearJournal(deps.config, phase); // the fresh graph has a new lineage; old records can never match
    const state = loadFixerState(deps.config.stateDir, nightKey(nowOf(deps)));
    const remaining = remainingPlan(plan, state.units);
    savePlan(deps.config.stateDir, remaining, phase);
    return remaining.units.length === 0 ? emptyRun() : freshRun(deps, runner, remaining, phase);
  }
}

function emptyRun(): RunStatus {
  return { status: 'succeeded' };
}

/** Run (or resume) the units workflow of a phase from its plan file. Returns Omega's run status. */
export async function runUnits(deps: UnitsDeps, phase: Phase = 'main', runner: Runner = unitsRunner(deps, phase, loadPlan(deps.config.stateDir, phase))): Promise<string> {
  const plan = loadPlan(deps.config.stateDir, phase);
  const path = ckptFile(deps.config, phase);
  if (plan === undefined || plan.units.length === 0) {
    deps.runLog.log({ step: 'night', agent: 'workflow', event: 'no_units', detail: { phase } });
    rmSync(path, { force: true });
    clearJournal(deps.config, phase);
    return 'succeeded';
  }
  const result = existsSync(path) ? await resumeRun(deps, runner, plan, phase) : await freshRun(deps, runner, plan, phase);
  deps.runLog.log({ step: 'night', agent: 'workflow', event: 'omega_finished', detail: { phase, status: result.status } });
  if (result.status === 'succeeded') {
    rmSync(path, { force: true });
    clearJournal(deps.config, phase);
  }
  return result.status;
}

export const SCOUT_RETRIES = 5;
export const SCOUT_RETRY_WAIT_MS = 60_000;

/** Network errors and HTTP 5xx/429 (after the Sonar client's own short retries) are worth waiting out. */
export function isRetryableScoutError(err: unknown): boolean {
  const text = [err instanceof Error ? err.message : String(err), err instanceof Error && err.cause instanceof Error ? err.cause.message : '', err instanceof Error ? String((err.cause as { code?: unknown } | undefined)?.code ?? '') : '']
    .join(' ');
  return /HTTP (5\d\d|429)|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EPIPE|UND_ERR|socket|network/i.test(text);
}

/** The phase-start Scout: up to 5 retries, a minute apart, on retryable errors only. */
export async function scoutWithRetry(deps: NightDeps, phase: Phase): Promise<StepOutput> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let retry = 0; ; retry++) {
    try {
      return await deps.scoutAndPlan(phase);
    } catch (err) {
      if (retry >= SCOUT_RETRIES || !isRetryableScoutError(err)) throw err;
      const error = err instanceof Error ? err.message : String(err);
      deps.runLog.log({ step: 'night', agent: 'workflow', event: 'scout_retry', detail: { phase, retry: retry + 1, waitMs: SCOUT_RETRY_WAIT_MS, error } });
      await sleep(SCOUT_RETRY_WAIT_MS);
    }
  }
}

async function runScoutWorkflow(deps: NightDeps, phase: Phase): Promise<void> {
  const tools = new ToolRegistry();
  tools.register(tool({ name: 'scout', description: 'Scout and plan', inputSchema: { project: 'string' }, execute: async () => scoutWithRetry(deps, phase) }));
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const runner = new AgentWorkflowRunner({ runtime, agents: [], journal: false, onEvent: eventHandler(deps, false, phase) });
  const result = await runner.run(buildScoutWorkflow(), { input: { job: 'scout', phase } });
  if (result.status !== 'succeeded') throw new Error(`scout workflow ${result.status}`);
}

/** Runs both phases, then the Reporter once. A Reporter failure is logged and never changes the night's status. */
export async function runNight(deps: NightDeps): Promise<string> {
  const night = nightKey(nowOf(deps));
  try {
    return await runPhases(deps);
  } finally {
    if (deps.report !== undefined) {
      try {
        await deps.report(night);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        deps.runLog.log({ step: 'night', agent: 'workflow', event: 'report_failed', detail: { night, error } });
      }
    }
  }
}

async function runPhases(deps: NightDeps): Promise<string> {
  const { config, runLog } = deps;
  mkdirSync(config.stateDir, { recursive: true });
  if (existsSync(config.stopFile)) {
    runLog.log({ step: 'night', agent: 'workflow', event: 'stopped', detail: `stop file ${config.stopFile} present` });
    stopLogged.add(runLog);
    return 'stopped';
  }
  if (deps.preflight !== undefined) {
    try {
      await deps.preflight();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      runLog.log({ step: 'night', agent: 'workflow', event: 'preflight_failed', detail: { error } });
      return 'infra_error';
    }
    // The build works again: an earlier infra-error streak (which stopped a previous attempt) no longer applies.
    const st = loadFixerState(config.stateDir, nightKey(nowOf(deps)));
    if (st.infraStreak !== undefined) {
      delete st.infraStreak;
      saveFixerState(config.stateDir, st);
    }
  }
  // Resume at the last phase that has a checkpoint; later phases run after it, earlier ones are done.
  const phases: readonly Phase[] = deps.phases ?? ['main', 'test', 'reserve'];
  let start = 0;
  for (const [i, p] of phases.entries()) {
    if (existsSync(ckptFile(config, p)) && loadPlan(config.stateDir, p) !== undefined) start = i;
  }
  let status = 'succeeded';
  for (const [i, phase] of phases.entries()) {
    if (i < start) continue;
    if (i > start) {
      const blocked = phaseBlocker(deps, phase);
      if (blocked !== undefined) return blocked;
    }
    status = await runPhase(deps, phase);
    if (status !== 'succeeded') return status;
  }
  return status;
}

/** Scout (unless resuming a checkpoint) and then run the units workflow of one phase. */
async function runPhase(deps: NightDeps, phase: Phase): Promise<string> {
  const { config, runLog } = deps;
  runLog.log({ step: 'night', agent: 'workflow', event: 'phase_start', detail: { phase } });
  const resuming = existsSync(ckptFile(config, phase)) && loadPlan(config.stateDir, phase) !== undefined;
  if (!resuming) await runScoutWorkflow(deps, phase);
  return runUnits(deps, phase);
}

/** Returns the night's final status when a later phase must not start (it could only skip every unit). */
function phaseBlocker(deps: NightDeps, phase: Phase): string | undefined {
  const { config, runLog } = deps;
  const now = nowOf(deps);
  const reason = stopReason(config, loadFixerState(config.stateDir, nightKey(now)), true);
  if (reason === 'stop-file') {
    if (!stopLogged.has(runLog)) runLog.log({ step: 'night', agent: 'workflow', event: 'stopped', detail: `stop file ${config.stopFile} present` });
    stopLogged.add(runLog);
    return 'stopped';
  }
  if (reason === 'infra_error') {
    if (!stopLogged.has(runLog)) runLog.log({ step: 'night', agent: 'workflow', event: 'stopped', detail: { reason: 'infra_error' } });
    return 'infra_error';
  }
  const deadline = windowDeadline(deps);
  if (now.getTime() >= deadline.getTime()) {
    runLog.log({ step: 'night', agent: 'workflow', event: 'window_closed', detail: { phase, deadline: deadline.toISOString(), note: `${phase} phase not started` } });
    return 'succeeded';
  }
  if (reason !== undefined) {
    runLog.log({ step: 'night', agent: 'workflow', event: 'phase_skipped', detail: { phase, reason } });
    return 'succeeded';
  }
  return undefined;
}
