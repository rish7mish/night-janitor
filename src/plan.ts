import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QueueEntry } from './agents/scout.js';
import { SETTLED } from './lib/fixerstate.js';
import type { UnitState } from './lib/fixerstate.js';
import { unitKey, unitSlug } from './lib/git.js';
import { isReserveRule } from './agents/diffguard.js';

export interface PlanUnit {
  readonly file: string;
  readonly slug: string;
}

/** The frozen list of units a night works on. The Omega graph is built from it, so it must not change mid-run. */
export interface Plan {
  readonly units: readonly PlanUnit[];
}

/** Night phases: the main tier first, then the test tier (own plan, checkpoint and Scout pass). */
export type Phase = 'main' | 'test' | 'reserve';

/** Repo-relative prefix of the files a phase works on. */
export const PHASE_PREFIX: Readonly<Record<Phase, string>> = { main: 'src/main/', test: 'src/test/', reserve: 'src/' };

const planPath = (stateDir: string, phase: Phase): string => join(stateDir, phase === 'main' ? 'plan.json' : `plan-${phase}.json`);

export function loadPlan(stateDir: string, phase: Phase = 'main'): Plan | undefined {
  const path = planPath(stateDir, phase);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Plan) : undefined;
}

/** Atomic write: temp file then rename. */
export function savePlan(stateDir: string, plan: Plan, phase: Phase = 'main'): void {
  mkdirSync(stateDir, { recursive: true });
  const path = planPath(stateDir, phase);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(plan, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

function isSettled(units: Readonly<Record<string, UnitState>>, file: string): boolean {
  const status = units[file]?.status;
  return status !== undefined && SETTLED.includes(status);
}

/**
 * Files with pending issues, or with done commits the Verifier has not settled; sorted for a stable graph.
 * Only files under `pathPrefix` count, so the test phase never plans main files and vice versa.
 */
export function planUnits(
  queue: readonly QueueEntry[],
  units: Readonly<Record<string, UnitState>>,
  pathPrefix = '',
  filter: { readonly rules?: readonly string[] } = {},
): Plan {
  const files = new Set<string>();
  for (const e of queue) {
    if (!e.file.startsWith(pathPrefix)) continue;
    if (filter.rules !== undefined && !filter.rules.includes(e.rule)) continue;
    // Reserve entries only belong to the reserve phase; their unit key is separate from the file's main unit.
    if (filter.rules === undefined && isReserveRule(e.rule)) continue;
    const key = unitKey(e.file, e.rule);
    if (e.status === 'pending' || (e.status === 'done' && !isSettled(units, key))) files.add(key);
  }
  const sorted = [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { units: sorted.map((file) => ({ file, slug: unitSlug(file) })) };
}

/** The plan minus units that are verified, needs-you or no-commits. */
export function remainingPlan(plan: Plan, units: Readonly<Record<string, UnitState>>): Plan {
  return { units: plan.units.filter((u) => !isSettled(units, u.file)) };
}
