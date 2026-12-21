import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface UnitState {
  branch: string;
  /** SHA of the last commit recorded for this unit; a resumed unit resets to it. */
  lastCommit?: string;
  /** Verifier outcome; absent until the unit was verified. */
  status?: UnitStatus;
  reason?: string;
  /** Branch SHA and time of our last push, used to tell fresh Sonar analyses from stale ones. */
  pushedSha?: string;
  pushedAt?: string;
  prNumber?: number;
  /** Body of the last PR comment we posted; a comment is only posted when the verdict text changes. */
  lastVerdict?: string;
  /** A SonarQube follow-up routed through the workflow graph is in progress (cleared when the unit settles). */
  followUp?: FollowUpState;
}

/** Where a graph-routed follow-up stands; the verify step writes it, the fix step marks `fixRan`. */
export interface FollowUpState {
  /** Follow-up rounds started so far (this round included). */
  round: number;
  /** Fixes made by the rounds before this one. */
  fixed: number;
  /** Gate and issue count that triggered this round, for the verdict text. */
  base: string;
  /** The issues this round fixes, as logged. */
  issues: string[];
  /** Done queue entries of the unit when the round started; the round's fixes are the entries done beyond it. */
  doneBefore: number;
  /** Set by the fix step once this round's fix has finished. */
  fixRan?: boolean;
}

export type UnitStatus = 'verified' | 'needs-you' | 'no-commits';

/** Units the Verifier has settled; the plan and the resume fallback skip them. */
export const SETTLED: readonly UnitStatus[] = ['verified', 'needs-you', 'no-commits'];

export interface FixerState {
  /** Night this state belongs to; cost and PR counts reset when it changes. */
  night: string;
  costUsd: number;
  /** Units (files) started tonight; maxPrsPerNight counts these. */
  startedUnits: string[];
  /** ISO time after which no new unit starts tonight; fixed on the first run of the night so resumes keep it. */
  windowEnd?: string;
  /** Consecutive verify infrastructure errors (mvn never really ran); 3 stops the night. */
  infraStreak?: number;
  units: Record<string, UnitState>;
}

/** A night runs from noon to noon UTC, so a run crossing midnight keeps one night key. */
export function nightKey(now: Date): string {
  return new Date(now.getTime() - 12 * 3_600_000).toISOString().slice(0, 10);
}

function freshState(night: string, units: Record<string, UnitState> = {}): FixerState {
  return { night, costUsd: 0, startedUnits: [], units };
}

export function loadFixerState(stateDir: string, night: string): FixerState {
  const path = join(stateDir, 'fixer.json');
  if (!existsSync(path)) return freshState(night);
  const saved = JSON.parse(readFileSync(path, 'utf8')) as FixerState;
  return saved.night === night ? saved : freshState(night, saved.units);
}

/** Adds spend to the saved state when it belongs to `night` (an old night's file is never touched). */
export function addCostToState(stateDir: string, night: string, usd: number): boolean {
  const path = join(stateDir, 'fixer.json');
  if (!existsSync(path)) return false;
  const saved = JSON.parse(readFileSync(path, 'utf8')) as FixerState;
  if (saved.night !== night) return false;
  saved.costUsd += usd;
  saveFixerState(stateDir, saved);
  return true;
}

/** Atomic write: temp file then rename. */
export function saveFixerState(stateDir: string, state: FixerState): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'fixer.json');
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}
