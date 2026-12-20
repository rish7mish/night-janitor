import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface RunLogEntry {
  readonly ts: string;
  readonly runId: string;
  readonly pid: number;
  readonly step: string;
  readonly agent: string;
  readonly issueKey?: string;
  readonly event: string;
  readonly detail: unknown;
}

export interface LogInput {
  readonly step: string;
  readonly agent: string;
  readonly event: string;
  readonly issueKey?: string;
  readonly detail?: unknown;
}

export interface RunLog {
  readonly path: string;
  log(input: LogInput): RunLogEntry;
}

/**
 * Log label, the `-<label>` part of runs/<date>-<label>.jsonl: 'night' for the official run (the only one the
 * Reporter reads), 'scout-dryrun' and 'fix' for CLI runs, 'report' for the report command, or a --label such as 'rehearsal'.
 */
export type RunLogKind = string;

export function runLogPath(runsDir: string, now: Date, kind: RunLogKind = 'night'): string {
  const day = now.toISOString().slice(0, 10);
  return join(runsDir, `${day}-${kind}.jsonl`);
}

/** Append-only JSONL log. The only file operation used is appendFileSync (flag "a"). */
export function createRunLog(
  runsDir: string,
  runId: string,
  clock: () => Date = () => new Date(),
  kind: RunLogKind = 'night',
): RunLog {
  mkdirSync(runsDir, { recursive: true });
  const path = runLogPath(runsDir, clock(), kind);
  return {
    path,
    log(input: LogInput): RunLogEntry {
      const now = clock();
      const entry: RunLogEntry = {
        ts: now.toISOString(),
        runId,
        pid: process.pid,
        step: input.step,
        agent: input.agent,
        ...(input.issueKey === undefined ? {} : { issueKey: input.issueKey }),
        event: input.event,
        detail: input.detail ?? null,
      };
      appendFileSync(runLogPath(runsDir, now, kind), `${JSON.stringify(entry)}\n`, { flag: 'a' });
      return entry;
    },
  };
}
