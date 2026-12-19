import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface UnitState {
  branch: string;
  /** SHA of the last commit recorded for this unit; a resumed unit resets to it. */
  lastCommit?: string;
}

export interface FixerState {
  /** Night this state belongs to; cost and PR counts reset when it changes. */
  night: string;
  costUsd: number;
  /** Units (files) started tonight; maxPrsPerNight counts these. */
  startedUnits: string[];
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

/** Atomic write: temp file then rename. */
export function saveFixerState(stateDir: string, state: FixerState): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'fixer.json');
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}
