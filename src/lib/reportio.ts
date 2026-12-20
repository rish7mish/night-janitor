import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nightKey } from './fixerstate.js';
import type { FixerState } from './fixerstate.js';
import type { IssueOps } from './github.js';
import type { RunLogEntry } from './runlog.js';

/** The only log label the Reporter reads: rehearsals and CLI runs never mix into the official night. */
export const REPORT_LOG_LABEL = 'night';

export const issueTitle = (night: string): string => `Night Janitor morning report - ${night}`;

/** Official night: `<date>-morning-report.md`; any other label: `<date>-<label>-report.md`. */
export const reportPath = (runsDir: string, night: string, label: string = REPORT_LOG_LABEL): string =>
  join(runsDir, label === REPORT_LOG_LABEL ? `${night}-morning-report.md` : `${night}-${label}-report.md`);

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function readJsonl(path: string): RunLogEntry[] {
  if (!existsSync(path)) return [];
  const out: RunLogEntry[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      out.push(JSON.parse(line) as RunLogEntry);
    } catch {
      // a torn last line after a hard kill: the rest of the log is still good
    }
  }
  return out;
}

/**
 * Events of one night from the "night"-labelled logs. A night runs noon to noon UTC, so it can span
 * `<D>-night.jsonl` and `<D+1>-night.jsonl`; only events whose own night key is D are kept.
 */
export function readNightEvents(runsDir: string, night: string, label: string = REPORT_LOG_LABEL): RunLogEntry[] {
  const events = [night, nextDay(night)].flatMap((day) => readJsonl(join(runsDir, `${day}-${label}.jsonl`)));
  return events.filter((e) => nightKey(new Date(e.ts)) === night);
}

/** fixer.json, but only when it describes this night (it keeps no history of older nights). */
export function readFixerStateFor(stateDir: string, night: string): FixerState | undefined {
  const path = join(stateDir, 'fixer.json');
  if (!existsSync(path)) return undefined;
  const saved = JSON.parse(readFileSync(path, 'utf8')) as FixerState;
  return saved.night === night ? saved : undefined;
}

export function writeReport(path: string, markdown: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, markdown);
}

export interface PublishedIssue {
  readonly action: 'created' | 'updated';
  readonly number: number;
  readonly url: string;
}

/** Idempotent: the issue titled for this night is edited when it exists, created otherwise. */
export async function publishIssue(issues: IssueOps, night: string, bodyFile: string): Promise<PublishedIssue> {
  const title = issueTitle(night);
  const existing = await issues.findIssue(title);
  if (existing !== undefined) {
    await issues.updateIssue(existing.number, title, bodyFile);
    return { action: 'updated', number: existing.number, url: existing.url };
  }
  const created = await issues.createIssue(title, bodyFile);
  return { action: 'created', number: created.number, url: created.url };
}
