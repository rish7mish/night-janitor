import { randomUUID } from 'node:crypto';
import { loadEnvFile } from 'node:process';
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import type { Config } from './config.js';
import { runScout } from './agents/scout.js';
import type { ScoutResult, Summary } from './agents/scout.js';
import { createRunLog } from './lib/runlog.js';
import { SonarClient } from './lib/sonar.js';
import { runNight } from './workflow.js';

function makeContext(config: Config, command: string | undefined) {
  if (config.sonarToken === '') throw new Error('SONAR_TOKEN is not set (put it in .env)');
  const kind = command === 'scout' ? 'scout-dryrun' : 'night';
  const runLog = createRunLog(config.runsDir, randomUUID(), () => new Date(), kind);
  const sonar = new SonarClient({ baseUrl: config.sonarBaseUrl, token: config.sonarToken });
  return { runLog, sonar };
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
  const { runLog, sonar } = makeContext(config, command);
  if (command === 'scout') {
    const result = await runScout(config, {
      runLog,
      fetchIssues: () => sonar.fetchAllOpenIssues(config.sonarProject),
    });
    printScout(result);
  } else if (command === 'night') {
    console.log(`night: ${await runNight({ config, runLog, sonar })}`);
  } else {
    throw new Error('usage: index.ts <scout|night>');
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
