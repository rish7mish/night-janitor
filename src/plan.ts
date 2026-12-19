import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QueueEntry } from './agents/scout.js';
import { SETTLED } from './lib/fixerstate.js';
import type { UnitState } from './lib/fixerstate.js';
import { unitSlug } from './lib/git.js';

export interface PlanUnit {
  readonly file: string;
  readonly slug: string;
}

/** The frozen list of units a night works on. The Omega graph is built from it, so it must not change mid-run. */
export interface Plan {
  readonly units: readonly PlanUnit[];
}

const planPath = (stateDir: string): string => join(stateDir, 'plan.json');

export function loadPlan(stateDir: string): Plan | undefined {
  const path = planPath(stateDir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Plan) : undefined;
}

/** Atomic write: temp file then rename. */
export function savePlan(stateDir: string, plan: Plan): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(`${planPath(stateDir)}.tmp`, `${JSON.stringify(plan, null, 2)}\n`);
  renameSync(`${planPath(stateDir)}.tmp`, planPath(stateDir));
}

function isSettled(units: Readonly<Record<string, UnitState>>, file: string): boolean {
  const status = units[file]?.status;
  return status !== undefined && SETTLED.includes(status);
}

/** Files with pending issues, or with done commits the Verifier has not settled; sorted for a stable graph. */
export function planUnits(queue: readonly QueueEntry[], units: Readonly<Record<string, UnitState>>): Plan {
  const files = new Set<string>();
  for (const e of queue) {
    if (e.status === 'pending' || (e.status === 'done' && !isSettled(units, e.file))) files.add(e.file);
  }
  const sorted = [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { units: sorted.map((file) => ({ file, slug: unitSlug(file) })) };
}

/** The plan minus units that are verified, needs-you or no-commits. */
export function remainingPlan(plan: Plan, units: Readonly<Record<string, UnitState>>): Plan {
  return { units: plan.units.filter((u) => !isSettled(units, u.file)) };
}
