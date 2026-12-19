/**
 * Omega workflow wiring (pattern from cookbook 39, crash-safe checkpoints).
 * Omega re-runs the interrupted step on resume, so every step here is idempotent:
 * the Scout merges into state/queue.json by issue key; the Fixer resets its worktree before each unit;
 * stubs only log.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentWorkflowCheckpoint, AgentWorkflowRunOutput, AgentWorkflowStreamEvent } from '@future-agi/omega-core';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from '@future-agi/omega-core';
import { runFixer } from './agents/fixer.js';
import type { FixerDeps } from './agents/fixer.js';
import { runScout } from './agents/scout.js';
import type { Config } from './config.js';
import type { RunLog } from './lib/runlog.js';
import type { SonarClient } from './lib/sonar.js';

export interface WorkflowDeps {
  readonly config: Config;
  readonly runLog: RunLog;
  readonly sonar: SonarClient;
  readonly fixer: FixerDeps;
}

function stubTool(name: string, agent: string, runLog: RunLog) {
  return tool({
    name,
    description: `${agent} (stub: not implemented yet)`,
    inputSchema: { agent: 'string' },
    execute: async () => {
      runLog.log({ step: name, agent, event: 'not_implemented', detail: 'stub node, passes through' });
      return { agent, implemented: false };
    },
  });
}

function scoutTool(deps: WorkflowDeps) {
  return tool({
    name: 'scout',
    description: 'Fetch Sonar issues, classify, and persist the queue',
    inputSchema: { project: 'string' },
    execute: async () => {
      const result = await runScout(deps.config, {
        runLog: deps.runLog,
        fetchIssues: () => deps.sonar.fetchAllOpenIssues(deps.config.sonarProject),
      });
      return { queued: result.queue.length, workUnits: result.units.length };
    },
  });
}

/**
 * Fixer node. Durable per-issue checkpoints live in state/fixer.json and state/queue.json (atomic writes).
 * If Omega re-runs this step after a kill, runFixer resumes at the first pending issue: prepareUnit
 * resets the worktree to the last recorded commit, so the interrupted issue is simply redone.
 */
function fixerTool(deps: WorkflowDeps) {
  return tool({
    name: 'fixer',
    description: 'Fix queued SAFE issues one file at a time, verify, commit locally',
    inputSchema: { agent: 'string' },
    execute: async () => {
      const s = await runFixer(deps.fixer);
      return { done: s.done, alreadyResolved: s.alreadyResolved, refused: s.refused, stoppedBy: s.stoppedBy ?? null };
    },
  });
}

export function buildWorkflow() {
  return defineWorkflow({
    id: 'night-janitor',
    name: 'Night Janitor: Scout -> Fixer -> Verifier -> Reporter',
    steps: [
      inputStep(),
      toolStep('scout', 'scout', { arguments: { project: 'sonar' } }),
      toolStep('fixer', 'fixer', { arguments: { agent: 'fixer' } }),
      toolStep('verifier', 'verifier', { arguments: { agent: 'verifier' } }),
      toolStep('reporter', 'reporter', { arguments: { agent: 'reporter' } }),
      outputStep('final', { inputFrom: 'nodes.reporter.content' }),
    ],
  }).workflow;
}

export async function runNight(deps: WorkflowDeps): Promise<string> {
  const { config, runLog } = deps;
  mkdirSync(config.stateDir, { recursive: true });
  const ckptPath = join(config.stateDir, 'checkpoint.json');

  const onEvent = (event: AgentWorkflowStreamEvent): void => {
    if (event.kind !== 'workflow.checkpointed') return;
    writeFileSync(`${ckptPath}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
    renameSync(`${ckptPath}.tmp`, ckptPath);
  };

  const tools = new ToolRegistry();
  tools.register(scoutTool(deps));
  tools.register(fixerTool(deps));
  tools.register(stubTool('verifier', 'verifier', runLog));
  tools.register(stubTool('reporter', 'reporter', runLog));
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
  const runner = new AgentWorkflowRunner({ runtime, agents: [], onEvent });
  const workflow = buildWorkflow();

  if (existsSync(config.stopFile)) {
    runLog.log({ step: 'night', agent: 'workflow', event: 'stopped', detail: `stop file ${config.stopFile} present` });
    return 'stopped';
  }
  const result = await startOrResume(runner, workflow, ckptPath, runLog);
  runLog.log({ step: 'night', agent: 'workflow', event: 'finished', detail: { status: result.status } });
  if (result.status === 'succeeded') rmSync(ckptPath, { force: true });
  return result.status;
}

async function startOrResume(
  runner: AgentWorkflowRunner,
  workflow: ReturnType<typeof buildWorkflow>,
  ckptPath: string,
  runLog: RunLog,
): Promise<AgentWorkflowRunOutput> {
  if (!existsSync(ckptPath)) {
    runLog.log({ step: 'night', agent: 'workflow', event: 'run_fresh', detail: null });
    return runner.run(workflow, { input: { job: 'night' } });
  }
  const { checkpoint } = JSON.parse(readFileSync(ckptPath, 'utf8')) as {
    checkpoint: AgentWorkflowCheckpoint;
  };
  runLog.log({ step: 'night', agent: 'workflow', event: 'resume', detail: { superstep: checkpoint.superstep } });
  return runner.resume(workflow, { input: checkpoint.state.input ?? null }, { checkpoint });
}
