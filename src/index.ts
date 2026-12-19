import { randomUUID } from 'node:crypto';
import { loadEnvFile } from 'node:process';
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import type { Config } from './config.js';
import { runScout } from './agents/scout.js';
import type { ScoutResult, Summary } from './agents/scout.js';
import { runFixer } from './agents/fixer.js';
import type { FixerSummary } from './agents/fixer.js';
import { createFixerDeps } from './fixerdeps.js';
import { parseFixArgs } from './lib/args.js';
import { createRunLog } from './lib/runlog.js';
import type { RunLogKind } from './lib/runlog.js';
import { SonarClient } from './lib/sonar.js';
import { runNight } from './workflow.js';

function logKind(command: string | undefined): RunLogKind {
  if (command === 'scout') return 'scout-dryrun';
  return command === 'fix' ? 'fix' : 'night';
}

function makeSonar(config: Config): SonarClient {
  if (config.sonarToken === '') throw new Error('SONAR_TOKEN is not set (put it in .env)');
  return new SonarClient({ baseUrl: config.sonarBaseUrl, token: config.sonarToken });
}

function makeRunLog(config: Config, command: string | undefined) {
  return createRunLog(config.runsDir, randomUUID(), () => new Date(), logKind(command));
}

function printFixer(s: FixerSummary): void {
  console.log(`fixer: done=${s.done} already-resolved=${s.alreadyResolved} refused=${s.refused} skipped=${s.skipped}`);
  console.log(`cost tonight: $${s.costUsd.toFixed(2)}${s.stoppedBy === undefined ? '' : `; stopped by ${s.stoppedBy}`}`);
}

/** Locale-independent code-unit ordering, so output is deterministic. */
export function compareRules(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function formatSummary(summary: Summary): string {
  const lines = ['rule                SAFE  RISKY  NEVER'];
  for (const rule of Object.keys(summary.byRule).sort(compareRules)) {
    const r = summary.byRule[rule];
    if (r) lines.push(`${rule.padEnd(18)} ${String(r.SAFE).padStart(5)} ${String(r.RISKY).padStart(6)} ${String(r.NEVER).padStart(6)}`);
  }
  const t = summary.totals;
  lines.push(`${'TOTAL'.padEnd(18)} ${String(t.SAFE).padStart(5)} ${String(t.RISKY).padStart(6)} ${String(t.NEVER).padStart(6)}`);
  return lines.join('\n');
}

function printScout(result: ScoutResult): void {
  console.log(formatSummary(result.summary));
  console.log(`\nQueue: ${result.queue.length} SAFE issues in ${result.units.length} work units (one per file)`);
  for (const unit of result.units) {
    console.log(`  ${unit.file}: ${unit.entries.map((e) => `${e.rule.replace('java:', '')}@${e.line}`).join(', ')}`);
  }
}

async function main(): Promise<void> {
  if (existsSync('.env')) loadEnvFile('.env');
  const config = loadConfig();
  const command = process.argv[2];
  const runLog = makeRunLog(config, command);
  if (command === 'scout') {
    const sonar = makeSonar(config);
    const result = await runScout(config, {
      runLog,
      fetchIssues: () => sonar.fetchAllOpenIssues(config.sonarProject),
    });
    printScout(result);
  } else if (command === 'fix') {
    printFixer(await runFixer(createFixerDeps(config, runLog), parseFixArgs(process.argv.slice(3))));
  } else if (command === 'night') {
    const sonar = makeSonar(config);
    console.log(`night: ${await runNight({ config, runLog, sonar, fixer: createFixerDeps(config, runLog) })}`);
  } else {
    throw new Error('usage: index.ts <scout|fix|night>');
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
