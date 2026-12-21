import { randomUUID } from 'node:crypto';
import { loadEnvFile } from 'node:process';
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import type { Config } from './config.js';
import { runScout } from './agents/scout.js';
import type { ScoutResult, Summary } from './agents/scout.js';
import { runFixer } from './agents/fixer.js';
import type { FixerSummary } from './agents/fixer.js';
import { verifyUnit } from './agents/verifier.js';
import { createFixerDeps, createNightDeps, createReporterDeps, createVerifierDeps, requireSonar } from './fixerdeps.js';
import { runReporter, formatConsole } from './agents/reporter.js';
import { nightKey } from './lib/fixerstate.js';
import { resetState } from './lib/reset.js';
import { parseFixArgs, parseNightArgs, parseReportArgs } from './lib/args.js';
import { createRunLog } from './lib/runlog.js';
import type { RunLog, RunLogKind } from './lib/runlog.js';
import { runNight } from './workflow.js';
import { EXIT_FATAL, EXIT_RETRY, exitCodeForStatus } from './lib/disk.js';

/** `night` logs to runs/<date>-<label>.jsonl (default label "night"); only that default feeds the morning report. */
function logKind(command: string | undefined, argv: readonly string[]): RunLogKind {
  if (command === 'scout') return 'scout-dryrun';
  if (command === 'fix') return 'fix';
  if (command === 'report') return 'report';
  return command === 'night' ? parseNightArgs(argv).label : 'night';
}

function makeRunLog(config: Config, command: string | undefined, argv: readonly string[]) {
  return createRunLog(config.runsDir, randomUUID(), () => new Date(), logKind(command, argv));
}

function printFixer(s: FixerSummary): void {
  console.log(`fixer: done=${s.done} already-resolved=${s.alreadyResolved} refused=${s.refused} skipped=${s.skipped}`);
  console.log(`cost tonight: $${s.costUsd.toFixed(2)}${s.stoppedBy === undefined ? '' : `; stopped by ${s.stoppedBy}`}`);
}

async function runFixCommand(config: Config, runLog: RunLog, argv: readonly string[]): Promise<void> {
  const args = parseFixArgs(argv);
  if (args.verify === true && args.file === undefined) throw new Error('--verify needs --file <path>');
  const verifier = args.verify === true ? createVerifierDeps(config, runLog, requireSonar(config)) : undefined;
  printFixer(await runFixer(createFixerDeps(config, runLog), args));
  if (verifier !== undefined && args.file !== undefined) {
    const o = await verifyUnit(verifier, args.file);
    console.log(`verifier: ${o.status}${o.pr === undefined ? '' : ` PR #${o.pr}`}${o.reason === undefined ? '' : ` (${o.reason})`}`);
  }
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

/** Set once the night is really under way; setup errors (config, usage, missing binaries) exit 1 and are not retried. */
let retryable = false;

async function main(): Promise<void> {
  if (existsSync('.env')) loadEnvFile('.env');
  const config = loadConfig();
  const command = process.argv[2];
  const runLog = makeRunLog(config, command, process.argv.slice(3));
  if (command === 'scout') {
    const sonar = requireSonar(config);
    const result = await runScout(config, {
      runLog,
      fetchIssues: () => sonar.fetchAllOpenIssues(config.sonarProject),
    });
    printScout(result);
  } else if (command === 'fix') {
    await runFixCommand(config, runLog, process.argv.slice(3));
  } else if (command === 'night') {
    const { label, phases } = parseNightArgs(process.argv.slice(3));
    const deps = createNightDeps(config, runLog, label, phases);
    retryable = true; // from here on a failure is worth a supervised restart
    const status = await runNight(deps);
    console.log(`night (${label}): ${status}`);
    process.exitCode = exitCodeForStatus(status);
  } else if (command === 'reset-state') {
    const r = resetState(config.stateDir);
    console.log(`reset-state: ${r.requeued} queue entries back to pending, ${r.unitsCleared} unit verdicts cleared, plan, checkpoint and tool-journal files removed`);
  } else if (command === 'report') {
    const args = parseReportArgs(process.argv.slice(3));
    const deps = createReporterDeps(config, runLog, { intro: !args.noIntro, issue: !args.noIssue });
    console.log(formatConsole(await runReporter(deps, args.date ?? nightKey(new Date()), args.label)));
  } else {
    throw new Error('usage: index.ts <scout|fix|night [--label <name>]|report [--date YYYY-MM-DD] [--no-issue] [--no-intro]>');
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(retryable ? EXIT_RETRY : EXIT_FATAL);
});
