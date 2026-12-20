import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config, RuleTier } from '../config.js';
import type { RunLog } from '../lib/runlog.js';
import type { SonarIssue } from '../lib/sonar.js';
import { unitKey } from '../lib/git.js';

export type Classification = 'SAFE' | 'RISKY' | 'NEVER';
/** 'already-resolved' = the Fixer re-checked and the issue was gone; this is not a failure. */
export type EntryStatus = 'pending' | 'done' | 'refused' | 'already-resolved';

export interface Decision {
  readonly class: Classification;
  readonly reason: string;
}

export interface ClassifiedIssue {
  readonly issue: SonarIssue;
  readonly file: string;
  readonly decision: Decision;
}

export interface QueueEntry {
  readonly key: string;
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly status: EntryStatus;
  /**
   * NOTE FOR THE FIXER: before fixing, re-check that this issue still exists at this line
   * (two issues can share a line, e.g. S1125@73 in BasicSingleEraDateTimeField). If it is
   * gone, set status to 'already-resolved' (not a failure).
   * TODO(fixer): implement the re-check; the Scout only sets this flag.
   */
  readonly recheckBeforeFix: true;
  /** Why the Fixer set this status (refused / already-resolved). */
  readonly reason?: string;
  /** SHA of the Fixer's commit when status is done. */
  readonly commit?: string;
  /** USD the Fixer spent on this issue (all attempts). */
  readonly costUsd?: number;
}

/** One file = one work unit (one branch + one PR later); issues bottom-up (line descending). */
export interface WorkUnit {
  readonly file: string;
  readonly entries: readonly QueueEntry[];
}

export interface Summary {
  readonly byRule: Readonly<Record<string, Readonly<Record<Classification, number>>>>;
  readonly totals: Readonly<Record<Classification, number>>;
}

/** Sonar component keys look like `project:path/in/repo`. */
export function toRelativePath(component: string, project: string): string {
  const prefix = `${project}:`;
  return component.startsWith(prefix) ? component.slice(prefix.length) : component;
}

function tiersForRule(rule: string, tiers: readonly RuleTier[]): readonly RuleTier[] {
  return tiers.filter((t) => t.rules.includes(rule));
}

/**
 * Stub: files touched by an open janitor PR. Later this will query GitHub (fork only).
 */
export function getFilesTouchedByOpenPrs(): ReadonlySet<string> {
  return new Set<string>();
}

/** Pure, deterministic classification. */
export function classify(
  issue: SonarIssue,
  file: string,
  config: Pick<Config, 'ruleTiers'>,
  touchedFiles: ReadonlySet<string>,
): Decision {
  const ruleTiers = tiersForRule(issue.rule, config.ruleTiers);
  if (ruleTiers.length === 0) return { class: 'NEVER', reason: `rule ${issue.rule} is not in any tier` };
  const matching = ruleTiers.filter((t) => file.startsWith(t.pathPrefix));
  const enabled = matching.find((t) => t.enabled);
  if (matching.length === 0) return { class: 'NEVER', reason: `${file} is outside the paths of every tier for ${issue.rule}` };
  if (enabled === undefined) return { class: 'NEVER', reason: `tier "${matching[0]?.name}" is disabled for ${file}` };
  if (issue.line === undefined) return { class: 'RISKY', reason: 'issue has no line number' };
  if (touchedFiles.has(file)) return { class: 'RISKY', reason: 'file is touched by an open janitor PR' };
  return { class: 'SAFE', reason: `rule ${issue.rule} in enabled tier "${enabled.name}" with a line number` };
}

/**
 * LLM HOOK (not active yet): later this calls an LLM to double-check SAFE decisions.
 * Today it returns the deterministic decision unchanged.
 */
export function triage(_issue: SonarIssue, _codeSnippet: string, decision: Decision): Decision {
  return decision;
}

export function classifyAll(
  issues: readonly SonarIssue[],
  config: Pick<Config, 'ruleTiers' | 'sonarProject'>,
  touchedFiles: ReadonlySet<string> = getFilesTouchedByOpenPrs(),
): ClassifiedIssue[] {
  return issues.map((issue) => {
    const file = toRelativePath(issue.component, config.sonarProject);
    const decision = triage(issue, '', classify(issue, file, config, touchedFiles));
    return { issue, file, decision };
  });
}

function compareEntries(a: QueueEntry, b: QueueEntry): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.line !== b.line) return b.line - a.line; // bottom-up: fixes don't shift earlier lines
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** Entries this pass can see: rule and path match an enabled tier. Pending entries of other tiers are not its business. */
export function scoutScope(config: Pick<Config, 'ruleTiers'>): (e: QueueEntry) => boolean {
  return (e) => config.ruleTiers.some((t) => t.enabled && t.rules.includes(e.rule) && e.file.startsWith(t.pathPrefix));
}

/** SAFE issues only, sorted by file, then line descending (bottom-up), then key. */
export function buildQueue(classified: readonly ClassifiedIssue[]): QueueEntry[] {
  const entries: QueueEntry[] = [];
  for (const c of classified) {
    if (c.decision.class !== 'SAFE' || c.issue.line === undefined) continue;
    entries.push({
      key: c.issue.key,
      rule: c.issue.rule,
      file: c.file,
      line: c.issue.line,
      message: c.issue.message,
      status: 'pending',
      recheckBeforeFix: true,
    });
  }
  return entries.sort(compareEntries);
}

/**
 * Merge a fresh queue into the persisted one, keyed by issue key.
 * done/refused entries are kept untouched and never re-queued; pending entries
 * no longer reported open are dropped. Idempotent: merge(merge(a,b),b) == merge(a,b).
 */
export function mergeQueue(
  existing: readonly QueueEntry[],
  fresh: readonly QueueEntry[],
  /** Which entries this scout pass covers; pending entries outside it are kept untouched. Default: all. */
  inScope: (e: QueueEntry) => boolean = () => true,
): QueueEntry[] {
  const closed = new Map(existing.filter((e) => e.status !== 'pending').map((e) => [e.key, e]));
  for (const e of existing) {
    if (e.status === 'pending' && !inScope(e)) closed.set(e.key, e);
  }
  const merged = new Map<string, QueueEntry>(closed);
  for (const entry of fresh) {
    if (!closed.has(entry.key)) merged.set(entry.key, entry);
  }
  return [...merged.values()].sort(compareEntries);
}

export interface KeyedUnit extends WorkUnit {
  /** Unit key: the file path, or `reserve:<file>` for empty-block entries (see lib/git.ts). */
  readonly key: string;
}

/** Pending entries grouped into units: one per (file, reserve or not), sorted by key. */
export function groupByUnit(entries: readonly QueueEntry[]): KeyedUnit[] {
  const units = new Map<string, QueueEntry[]>();
  for (const e of entries.filter((x) => x.status === 'pending')) {
    const k = unitKey(e.file, e.rule);
    const list = units.get(k) ?? [];
    list.push(e);
    units.set(k, list);
  }
  return [...units.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, list]) => ({ key, file: list[0]?.file ?? key, entries: [...list].sort(compareEntries) }));
}

export function groupByFile(entries: readonly QueueEntry[]): WorkUnit[] {
  const units = new Map<string, QueueEntry[]>();
  for (const e of entries.filter((x) => x.status === 'pending')) {
    const list = units.get(e.file) ?? [];
    list.push(e);
    units.set(e.file, list);
  }
  return [...units.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, list]) => ({ file, entries: [...list].sort(compareEntries) }));
}

export function summarize(classified: readonly ClassifiedIssue[]): Summary {
  const byRule: Record<string, Record<Classification, number>> = {};
  const totals: Record<Classification, number> = { SAFE: 0, RISKY: 0, NEVER: 0 };
  for (const c of classified) {
    const row = (byRule[c.issue.rule] ??= { SAFE: 0, RISKY: 0, NEVER: 0 });
    row[c.decision.class]++;
    totals[c.decision.class]++;
  }
  return { byRule, totals };
}

export function loadQueue(stateDir: string): QueueEntry[] {
  const path = join(stateDir, 'queue.json');
  if (!existsSync(path)) return [];
  return JSON.parse(readFileSync(path, 'utf8')) as QueueEntry[];
}

/** Write via temp file + rename so a crash never leaves a half-written queue. */
export function saveQueue(stateDir: string, entries: readonly QueueEntry[]): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'queue.json');
  writeFileSync(`${path}.tmp`, `${JSON.stringify(entries, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

/** Atomically set an entry's status (and reason/commit) in state/queue.json. */
export function updateEntry(
  stateDir: string,
  key: string,
  patch: Pick<QueueEntry, 'status'> & Partial<Pick<QueueEntry, 'reason' | 'commit' | 'costUsd'>>,
): void {
  const next = loadQueue(stateDir).map((e) => (e.key === key ? { ...e, ...patch } : e));
  saveQueue(stateDir, next);
}

/** NEVER decisions per rule, so the run log gets one summary line per rule instead of one per issue. */
export function countNeverByRule(classified: readonly ClassifiedIssue[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const c of classified) {
    if (c.decision.class === 'NEVER') counts[c.issue.rule] = (counts[c.issue.rule] ?? 0) + 1;
  }
  return counts;
}

export interface ScoutResult {
  readonly classified: readonly ClassifiedIssue[];
  readonly queue: readonly QueueEntry[];
  readonly units: readonly WorkUnit[];
  readonly summary: Summary;
}

export interface ScoutDeps {
  readonly fetchIssues: () => Promise<readonly SonarIssue[]>;
  readonly runLog: RunLog;
}

export async function runScout(config: Config, deps: ScoutDeps): Promise<ScoutResult> {
  const issues = await deps.fetchIssues();
  deps.runLog.log({ step: 'scout', agent: 'scout', event: 'fetched', detail: { count: issues.length } });
  const classified = classifyAll(issues, config);
  for (const [rule, count] of Object.entries(countNeverByRule(classified)).sort(([a], [b]) => (a < b ? -1 : 1))) {
    deps.runLog.log({ step: 'scout', agent: 'scout', event: 'never_summary', detail: { rule, count } });
  }
  for (const c of classified.filter((x) => x.decision.class !== 'NEVER')) {
    deps.runLog.log({
      step: 'scout',
      agent: 'scout',
      event: 'classified',
      issueKey: c.issue.key,
      detail: { rule: c.issue.rule, file: c.file, line: c.issue.line ?? null, ...c.decision },
    });
  }
  const queue = mergeQueue(loadQueue(config.stateDir), buildQueue(classified), scoutScope(config));
  saveQueue(config.stateDir, queue);
  const units = groupByFile(queue);
  const summary = summarize(classified);
  deps.runLog.log({
    step: 'scout',
    agent: 'scout',
    event: 'queue_saved',
    detail: { entries: queue.length, workUnits: units.length, totals: summary.totals },
  });
  return { classified, queue, units, summary };
}
