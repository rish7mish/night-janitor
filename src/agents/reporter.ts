/**
 * Reporter: the morning report. Facts come only from the "night" run logs of one night, fixer.json and
 * queue.json. Everything except the optional Tirion intro is generated from those facts, and the intro is
 * dropped unless every number in it appears in the stats JSON it was written from.
 */
import { FORK_REPO } from '../config.js';
import { isReserveRule } from './diffguard.js';
import type { Config } from '../config.js';
import { addCostToState } from '../lib/fixerstate.js';
import type { FixerState } from '../lib/fixerstate.js';
import type { IssueOps } from '../lib/github.js';
import { REPORT_LOG_LABEL, issueTitle, publishIssue, readFixerStateFor, readNightEvents, reportPath, writeReport } from '../lib/reportio.js';
import type { PublishedIssue } from '../lib/reportio.js';
import type { RunLog, RunLogEntry } from '../lib/runlog.js';
import { isTirionSummary, parseSummaryCost } from '../lib/tirion.js';
import type { TirionResult } from '../lib/tirion.js';
import { loadQueue } from './scout.js';
import type { QueueEntry } from './scout.js';

export type ReportPhase = 'main' | 'test' | 'reserve';

/** The reserve phase is identified by its rules; main and test by the file's folder. */
export const phaseOfFile = (file: string, rule = ''): ReportPhase =>
  isReserveRule(rule) ? 'reserve' : file.startsWith('src/test/') ? 'test' : 'main';

export interface Counts {
  fixed: number;
  refused: number;
  alreadyResolved: number;
  skipped: number;
}

export interface RuleRow extends Counts {
  readonly rule: string;
  readonly phase: ReportPhase;
}

export interface PrInfo {
  readonly file: string;
  readonly status: string;
  readonly pr?: number;
  readonly url?: string;
  readonly reason?: string;
}

export interface Incident {
  readonly ts: string;
  readonly text: string;
}

export interface ReasonCount {
  readonly reason: string;
  readonly count: number;
}

/** Compact, numbers-and-short-strings only: this is what Tirion sees and what the intro is validated against. */
export interface NightStats {
  readonly night: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly unattended: string;
  readonly unattendedMinutes: number;
  readonly fixed: number;
  readonly refused: number;
  readonly alreadyResolved: number;
  readonly skipped: number;
  readonly byPhase: Readonly<Record<ReportPhase, Counts>>;
  readonly prsReady: number;
  readonly prsNeedYou: number;
  readonly unitsWithoutCommits: number;
  readonly costUsd: number;
  readonly costText: string;
  readonly attemptsWithUnknownCost: number;
  readonly omegaResumes: number;
  readonly omegaCrashes: number;
  readonly windowClosed: boolean;
  readonly timeouts: number;
  readonly stoppedEarly: boolean;
  /** Issues fixed in follow-up rounds after SonarQube reported new issues on a PR. */
  readonly fixedAfterFeedback: number;
  /** refused + PRs needing you + crashes + timeouts + skipped issues. */
  readonly problems: number;
  readonly topRefusals: readonly ReasonCount[];
}

export interface NightDetails {
  readonly rules: readonly RuleRow[];
  readonly prs: readonly PrInfo[];
  readonly refusals: readonly ReasonCount[];
  /** Resumes, crashes and refused resumes, with timestamps. */
  readonly omegaIncidents: readonly Incident[];
  readonly timeouts: readonly Incident[];
  readonly stops: readonly Incident[];
  /** Units a stop (STOP file, caps) kept from starting; left pending for a later run. */
  readonly unitsNotStarted: number;
  readonly skippedUnits: readonly { readonly file: string; readonly reason: string }[];
  readonly timeline: readonly Incident[];
  readonly costAttempts: number;
  /** fixer.json's running cost counter, when it belongs to this night (it also counts rehearsals and the report). */
  readonly counterUsd?: number;
}

export interface NightReport {
  readonly stats: NightStats;
  readonly details: NightDetails;
}

type Det = Record<string, unknown>;
const detOf = (e: RunLogEntry): Det => (typeof e.detail === 'object' && e.detail !== null ? (e.detail as Det) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const errText = (v: unknown): string => (v === null || v === undefined ? 'unknown error' : typeof v === 'string' ? v : JSON.stringify(v));

/** `2026-12-19T21:03:12.000Z` -> `2026-12-19 21:03 UTC`. */
export const fmtMinute = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const fmtSecond = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;

export function fmtDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  return h > 0 ? `${h} h ${minutes % 60} min` : `${minutes} min`;
}

const normalizeReason = (reason: string): string => reason.replace(/\d+/g, 'N');

/** Groups reasons that differ only by numbers; a group of one keeps its exact text. */
function groupReasons(reasons: readonly string[]): ReasonCount[] {
  const groups = new Map<string, { first: string; count: number }>();
  for (const r of reasons) {
    const key = normalizeReason(r);
    const g = groups.get(key);
    if (g === undefined) groups.set(key, { first: r, count: 1 });
    else g.count++;
  }
  return [...groups.entries()]
    .map(([key, g]) => ({ reason: g.count === 1 ? g.first : key, count: g.count }))
    .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
}

/** Repeated identical entries become one line at the first time; the last time and the count are appended. */
function collapse(items: readonly Incident[]): Incident[] {
  const groups = new Map<string, { first: Incident; last: string; count: number }>();
  for (const i of items) {
    const g = groups.get(i.text);
    if (g === undefined) groups.set(i.text, { first: i, last: i.ts, count: 1 });
    else {
      g.count++;
      g.last = i.ts;
    }
  }
  return [...groups.values()].map((g) => (g.count === 1 ? g.first : { ts: g.first.ts, text: `${g.first.text} (x${g.count}, last at ${fmtSecond(g.last)})` }));
}

const zeroCounts = (): Counts => ({ fixed: 0, refused: 0, alreadyResolved: 0, skipped: 0 });

interface Tally {
  readonly meta: Map<string, { rule: string; file: string }>;
  readonly outcomes: Map<string, { outcome: string; reason: string }>;
}

function addRow(rows: Map<string, RuleRow>, rule: string, file: string, field: keyof Counts): void {
  const phase = phaseOfFile(file, rule);
  const key = `${rule}|${phase}`;
  const row = rows.get(key) ?? { rule, phase, ...zeroCounts() };
  row[field]++;
  rows.set(key, row);
}

const FIELD_OF_OUTCOME: Readonly<Record<string, keyof Counts>> = { done: 'fixed', refused: 'refused', 'already-resolved': 'alreadyResolved' };

/**
 * Pure: turns one night's events (any order, any labels already filtered) plus queue.json and fixer.json into stats.
 * Events written by the Reporter itself are ignored, so a re-run reports the same numbers.
 */
export function computeReport(
  rawEvents: readonly RunLogEntry[],
  queue: readonly QueueEntry[],
  state: FixerState | undefined,
  night: string,
): NightReport {
  const events = rawEvents
    .filter((e) => e.agent !== 'reporter' && e.step !== 'reporter')
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const tally: Tally = { meta: new Map(), outcomes: new Map() };
  const verdicts = new Map<string, { status: string; reason?: string; pr?: number }>();
  const prUrls = new Map<number, string>();
  const skippedUnits = new Map<string, string>();
  const omega: Incident[] = [];
  const timeouts: Incident[] = [];
  const stops: Incident[] = [];
  const notStarted = new Set<string>();
  let followUpFixed = 0;
  const timeline: Incident[] = [];
  let costUsd = 0;
  let costAttempts = 0;
  let unknownCost = 0;
  let resumes = 0;
  let stepFailures = 0;
  let workflowFailures = 0;
  let windowClosed = false;

  for (const e of events) {
    const d = detOf(e);
    switch (e.event) {
      case 'issue_start':
        if (e.issueKey !== undefined) tally.meta.set(e.issueKey, { rule: str(d['rule']) ?? 'unknown', file: str(d['file']) ?? '' });
        break;
      case 'issue_outcome':
        if (e.issueKey !== undefined) tally.outcomes.set(e.issueKey, { outcome: str(d['outcome']) ?? 'unknown', reason: str(d['reason']) ?? '' });
        break;
      case 'recovered_commit':
        if (e.issueKey !== undefined && !tally.outcomes.has(e.issueKey)) tally.outcomes.set(e.issueKey, { outcome: 'done', reason: '' });
        break;
      case 'tirion':
        if (e.agent !== 'fixer') break;
        if (typeof d['costUsd'] === 'number') {
          costUsd += d['costUsd'];
          costAttempts++;
        }
        if (d['timedOut'] === true) timeouts.push({ ts: e.ts, text: `Tirion timed out${e.issueKey === undefined ? '' : ` on issue ${e.issueKey}`}` });
        break;
      case 'cost_unparsed':
        unknownCost++;
        break;
      case 'verify':
        if (d['timedOut'] === true) timeouts.push({ ts: e.ts, text: `mvn test timed out${e.issueKey === undefined ? '' : ` on issue ${e.issueKey}`}` });
        break;
      case 'unit_verdict': {
        const file = str(d['file']);
        if (file === undefined) break;
        const reason = str(d['reason']);
        const pr = typeof d['pr'] === 'number' ? d['pr'] : undefined;
        verdicts.set(file, { status: str(d['status']) ?? 'unknown', ...(reason === undefined ? {} : { reason }), ...(pr === undefined ? {} : { pr }) });
        if (reason !== undefined && /did not finish|timed out/i.test(reason)) timeouts.push({ ts: e.ts, text: `${file}: ${reason}` });
        break;
      }
      case 'pr_created':
        if (typeof d['pr'] === 'number' && typeof d['url'] === 'string') prUrls.set(d['pr'], d['url']);
        break;
      case 'unit_skipped': {
        const file = str(d['file']);
        if (file !== undefined && !skippedUnits.has(file)) skippedUnits.set(file, str(d['reason']) ?? 'skipped');
        if (file !== undefined && str(d['reason']) === 'stopped') notStarted.add(file);
        break;
      }
      case 'omega_resume':
        resumes++;
        omega.push({ ts: e.ts, text: `Omega resumed (${str(d['message']) ?? 'from a checkpoint'}${str(d['phase']) === undefined ? '' : `, phase ${str(d['phase'])}`})` });
        timeline.push({ ts: e.ts, text: `Omega resume${str(d['phase']) === undefined ? '' : ` (${str(d['phase'])} phase)`}` });
        break;
      case 'omega_step_failed':
      case 'omega_workflow_failed': {
        if (e.event === 'omega_step_failed') stepFailures++;
        else workflowFailures++;
        const what = e.event === 'omega_step_failed' ? `step ${str(d['node']) ?? '?'} failed` : 'workflow failed';
        omega.push({ ts: e.ts, text: `Omega crash: ${what}: ${errText(d['error'])}` });
        timeline.push({ ts: e.ts, text: `Omega crash (${what})` });
        break;
      }
      case 'follow_up_result':
        if (typeof d['fixed'] === 'number') followUpFixed += d['fixed'];
        break;
      case 'omega_resume_refused':
        omega.push({ ts: e.ts, text: `Omega refused to resume, rebuilt a fresh graph: ${errText(d['reason'])}` });
        timeline.push({ ts: e.ts, text: 'Omega refused to resume; fell back to a fresh graph' });
        break;
      case 'phase_start':
        timeline.push({ ts: e.ts, text: `Phase start: ${str(d['phase']) ?? '?'}` });
        break;
      case 'phase_skipped':
        stops.push({ ts: e.ts, text: `Phase ${str(d['phase']) ?? '?'} not started: ${str(d['reason']) ?? 'unknown reason'}` });
        timeline.push({ ts: e.ts, text: `Phase ${str(d['phase']) ?? '?'} skipped (${str(d['reason']) ?? '?'})` });
        break;
      case 'stopped': {
        const reason = typeof e.detail === 'string' ? e.detail : (str(d['reason']) ?? 'unknown reason');
        const byFile = /stop[ -]file/i.test(reason);
        stops.push({ ts: e.ts, text: byFile ? 'Stopped by STOP file' : `Stopped early: ${reason}` });
        timeline.push({ ts: e.ts, text: byFile ? 'Stopped by STOP file' : `Stopped (${reason})` });
        break;
      }
      case 'window_closed':
        windowClosed = true;
        timeline.push({ ts: e.ts, text: `Window closed${str(d['deadline']) === undefined ? '' : ` (deadline ${fmtMinute(str(d['deadline']) ?? '')})`}: no new units after this` });
        break;
      default:
        break;
    }
  }

  const queueByKey = new Map(queue.map((q) => [q.key, q]));
  const rows = new Map<string, RuleRow>();
  const refusalReasons: string[] = [];
  const byPhase: Record<ReportPhase, Counts> = { main: zeroCounts(), test: zeroCounts(), reserve: zeroCounts() };
  const touchedFiles = new Set<string>([...verdicts.keys(), ...skippedUnits.keys()]);
  const total = zeroCounts();
  const bump = (rule: string, file: string, field: keyof Counts): void => {
    addRow(rows, rule, file, field);
    byPhase[phaseOfFile(file, rule)][field]++;
    total[field]++;
  };

  for (const [key, o] of tally.outcomes) {
    const meta = tally.meta.get(key) ?? queueByKey.get(key);
    const rule = meta?.rule ?? 'unknown';
    const file = meta?.file ?? '';
    const field = FIELD_OF_OUTCOME[o.outcome];
    if (field === undefined) continue;
    touchedFiles.add(file);
    bump(rule, file, field);
    if (field === 'refused') refusalReasons.push(o.reason === '' ? 'no reason recorded' : o.reason);
  }
  for (const q of queue) {
    if (q.status === 'pending') bump(q.rule, q.file, 'skipped');
  }

  const prs = buildPrs(verdicts, prUrls, state, touchedFiles);
  const times = events.map((e) => e.ts);
  const startedAt = times[0] ?? `${night}T12:00:00.000Z`;
  const endedAt = times[times.length - 1] ?? startedAt;
  const minutes = Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 60_000));
  const crashes = Math.max(stepFailures, workflowFailures);
  const ready = prs.filter((p) => p.status === 'verified').length;
  const needYou = prs.filter((p) => p.status === 'needs-you').length;
  const refusals = groupReasons(refusalReasons);
  const cost = Number(costUsd.toFixed(2));
  timeline.unshift({ ts: startedAt, text: 'First logged event' });
  timeline.push({ ts: endedAt, text: 'Last logged event' });

  const stats: NightStats = {
    night,
    startedAt: fmtMinute(startedAt),
    endedAt: fmtMinute(endedAt),
    unattended: fmtDuration(minutes),
    unattendedMinutes: minutes,
    fixed: total.fixed,
    refused: total.refused,
    alreadyResolved: total.alreadyResolved,
    skipped: total.skipped,
    byPhase,
    prsReady: ready,
    prsNeedYou: needYou,
    unitsWithoutCommits: prs.filter((p) => p.status === 'no-commits').length,
    costUsd: cost,
    costText: `$${cost.toFixed(2)}`,
    attemptsWithUnknownCost: unknownCost,
    omegaResumes: resumes,
    omegaCrashes: crashes,
    windowClosed,
    timeouts: timeouts.length,
    stoppedEarly: stops.length > 0,
    fixedAfterFeedback: followUpFixed,
    problems: total.refused + needYou + crashes + timeouts.length + total.skipped,
    topRefusals: refusals.slice(0, 5),
  };
  const details: NightDetails = {
    rules: [...rows.values()].sort((a, b) => (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : a.phase < b.phase ? -1 : a.phase > b.phase ? 1 : 0)),
    prs,
    refusals,
    omegaIncidents: omega,
    timeouts: collapse(timeouts),
    stops: collapse(stops),
    unitsNotStarted: notStarted.size,
    skippedUnits: [...skippedUnits.entries()].map(([file, reason]) => ({ file, reason })),
    timeline: collapse(timeline.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))),
    costAttempts,
    ...(state === undefined ? {} : { counterUsd: Number(state.costUsd.toFixed(2)) }),
  };
  return { stats, details };
}

/** Last verdict per file from the log, topped up from fixer.json (PR numbers, verdicts) for files touched tonight. */
function buildPrs(
  verdicts: ReadonlyMap<string, { status: string; reason?: string; pr?: number }>,
  prUrls: ReadonlyMap<number, string>,
  state: FixerState | undefined,
  touched: ReadonlySet<string>,
): PrInfo[] {
  const merged = new Map(verdicts);
  for (const [file, u] of Object.entries(state?.units ?? {})) {
    if (!touched.has(file)) continue;
    const have = merged.get(file);
    if (have === undefined && u.status !== undefined) {
      merged.set(file, { status: u.status, ...(u.reason === undefined ? {} : { reason: u.reason }), ...(u.prNumber === undefined ? {} : { pr: u.prNumber }) });
    } else if (have !== undefined && have.pr === undefined && u.prNumber !== undefined) {
      merged.set(file, { ...have, pr: u.prNumber });
    }
  }
  return [...merged.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, v]) => ({
      file,
      status: v.status,
      ...(v.pr === undefined ? {} : { pr: v.pr, url: prUrls.get(v.pr) ?? `https://github.com/${FORK_REPO}/pull/${v.pr}` }),
      ...(v.reason === undefined ? {} : { reason: v.reason }),
    }));
}

// ---- intro: one Tirion call, validated against the stats ----

/** Numbers in a text; thousands separators are dropped first ("1,234" is 1234). */
export function numbersIn(text: string): number[] {
  return (text.replace(/(?<=\d),(?=\d{3}(?!\d))/g, '').match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
}

const NUMBER_WORDS = /\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen)\b/i;
const ROSY = /\b(no (problems?|issues?|failures?)|flawless(ly)?|perfect(ly)?|smooth(ly)?|without (a )?(hitch|problem|issue)s?)\b/i;

const QUOTE_CHARS = '"\'`';

/** Removes quote characters from both ends. A linear scan: a regex like /["']+$/ backtracks quadratically on long runs. */
export function stripQuotes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && QUOTE_CHARS.includes(text.charAt(start))) start++;
  while (end > start && QUOTE_CHARS.includes(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

export type IntroCheck = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string };

/** Cleans Tirion's answer (drops the trailing cost line) and rejects anything not grounded in `stats`. */
export function validateIntro(raw: string, stats: NightStats): IntroCheck {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  while (lines.length > 0 && isTirionSummary(lines[lines.length - 1] ?? '')) lines.pop();
  const text = stripQuotes(lines.join(' ')).trim();
  if (text === '') return { ok: false, reason: 'empty intro' };
  if (text.length > 900) return { ok: false, reason: 'intro is longer than 900 characters' };
  const sentences = text.split(/(?<=[.!?])\s+/).length;
  if (sentences < 2 || sentences > 6) return { ok: false, reason: `intro has ${sentences} sentence(s), expected 3-4` };
  const allowed = new Set(numbersIn(JSON.stringify(stats)));
  const invented = numbersIn(text).filter((n) => !allowed.has(n));
  if (invented.length > 0) return { ok: false, reason: `number(s) not in the stats: ${[...new Set(invented)].join(', ')}` };
  const word = NUMBER_WORDS.exec(text)?.[0];
  if (word !== undefined) return { ok: false, reason: `spelled-out number "${word}" cannot be checked against the stats` };
  if (stats.problems > 0 && ROSY.test(text)) return { ok: false, reason: 'intro claims a clean night but the stats list problems' };
  return { ok: true, text };
}

export function buildIntroPrompt(stats: NightStats): string {
  return [
    'You write the opening of a morning report for Night Janitor, an overnight agent that fixes SonarQube issues and opens pull requests.',
    'Write a friendly "good morning" intro of 3 to 4 sentences from the JSON below.',
    'Rules:',
    '- Plain text, one paragraph: no markdown, no headings, no lists, no quotation marks around it.',
    '- Use ONLY numbers that appear in the JSON, written as digits exactly as they appear there (for example "$12.34" or "6 h 12 min"). Do not add, subtract, round, convert or estimate any number, and never spell a number out as a word.',
    '- Be honest: if anything was refused, crashed, timed out or needs the reader, say so. Do not say the night was clean, smooth or problem-free unless "problems" is 0.',
    '- Never mention JSON field names (such as prsNeedYou or omegaCrashes); say it in plain words.',
    '- Do not run commands, read files or use any tool; answer with the paragraph only.',
    'Stats JSON:',
    JSON.stringify(stats, null, 2),
  ].join('\n');
}

/** Fallback intro: a fixed template over the same numbers. */
export function plainIntro(s: NightStats): string {
  const problems = s.problems === 0 ? 'Nothing went wrong.' : 'Not everything went smoothly, so please read "What went wrong" below.';
  return [
    `Good morning! Night Janitor ran unattended for ${s.unattended} (${s.startedAt} to ${s.endedAt}).`,
    `It fixed ${s.fixed} issue(s), refused ${s.refused} and found ${s.alreadyResolved} already resolved; ${s.skipped} are still pending.`,
    `${s.prsReady} PR(s) are ready for review and ${s.prsNeedYou} need you; the Fixer spent ${s.costText}.`,
    problems,
  ].join(' ');
}

// ---- markdown ----

const list = (items: readonly string[], none: string): readonly string[] => (items.length === 0 ? [none] : items);
const prLine = (p: PrInfo): string => `- ${p.pr === undefined ? 'no PR number recorded' : `[#${p.pr}](${p.url ?? ''})`} \`${p.file}\`${p.reason === undefined ? '' : ` - ${p.reason}`}`;

export function renderReport(report: NightReport, intro: string): string {
  const { stats: s, details: d } = report;
  const ready = d.prs.filter((p) => p.status === 'verified');
  const needYou = d.prs.filter((p) => p.status === 'needs-you');
  const row = (label: string, value: string | number): string => `| ${label} | ${value} |`;
  const lines: string[] = [
    `# ${issueTitle(s.night)}`,
    '',
    intro,
    '',
    '## Headline numbers',
    '',
    '| | |',
    '|---|---|',
    row('Night (noon to noon UTC)', s.night),
    row('First / last logged event', `${s.startedAt} / ${s.endedAt}`),
    row('Unattended duration', s.unattended),
    row('Issues fixed', s.fixed),
    row('Issues refused', s.refused),
    row('Already resolved', s.alreadyResolved),
    row('Skipped (still pending in the queue)', s.skipped),
    row('Fixed after SonarQube feedback', s.fixedAfterFeedback),
    row('Fixed by phase (main / test / reserve)', `${s.byPhase.main.fixed} / ${s.byPhase.test.fixed} / ${s.byPhase.reserve.fixed}`),
    row('PRs ready for review', s.prsReady),
    row('PRs that need you', s.prsNeedYou),
    row('Omega resumes / crashes', `${s.omegaResumes} / ${s.omegaCrashes}`),
    row('Window closed', s.windowClosed ? 'yes' : 'no'),
    row('Fixer cost', s.costText),
    '',
    '## Needs you',
    '',
    `### Draft PRs that need a look (${needYou.length})`,
    ...list(needYou.map(prLine), 'None.'),
    '',
    `### Ready for review (${ready.length})`,
    ...list(ready.map(prLine), 'None.'),
    '',
    '## What went wrong',
    '',
    s.problems === 0 ? 'Nothing: no refusals, no needs-you units, no crashes, no timeouts and no skipped issues were logged.' : 'Everything below comes from the logs; nothing is left out.',
    '',
    `### Needs-you units (${needYou.length})`,
    ...list(needYou.map(prLine), 'None.'),
    '',
    `### Refusals (${s.refused})`,
    ...list(d.refusals.map((r) => `- ${r.count} x ${r.reason}`), 'None.'),
    '',
    `### Crashes and resumes (${d.omegaIncidents.length})`,
    ...list(d.omegaIncidents.map((i) => `- ${fmtSecond(i.ts)}: ${i.text}`), 'None.'),
    '',
    `### Timeouts (${d.timeouts.length})`,
    ...list(d.timeouts.map((i) => `- ${fmtSecond(i.ts)}: ${i.text}`), 'None.'),
    '',
    `### Stopped early or skipped (${d.stops.length + d.skippedUnits.length})`,
    ...list([...d.stops.map((i, n) => `- ${i.text} at ${fmtSecond(i.ts)}${n === 0 && d.unitsNotStarted > 0 ? `, ${d.unitsNotStarted} units not started` : ''}`), ...d.skippedUnits.map((u) => `- unit \`${u.file}\` not worked on: ${u.reason}`)], 'None.'),
    '',
    '## Per-rule table',
    '',
    '| Rule | Phase | Fixed | Refused | Already resolved | Skipped |',
    '|---|---|---:|---:|---:|---:|',
    ...d.rules.map((r) => `| ${r.rule} | ${r.phase} | ${r.fixed} | ${r.refused} | ${r.alreadyResolved} | ${r.skipped} |`),
    `| **Total** | | ${s.fixed} | ${s.refused} | ${s.alreadyResolved} | ${s.skipped} |`,
    '',
    '_Skipped = issues still pending in `queue.json` when this report was generated._',
    '',
    '## Timeline',
    '',
    ...d.timeline.map((t) => `- ${fmtSecond(t.ts)}: ${t.text}`),
    '',
    '## Cost',
    '',
    `- Fixer spend from the run log: ${s.costText} over ${d.costAttempts} Tirion attempt(s).`,
    s.attemptsWithUnknownCost === 0
      ? '- Every attempt reported a cost.'
      : `- ${s.attemptsWithUnknownCost} attempt(s) printed no readable cost; they are not in the total above, so the real spend may be higher.`,
    ...(d.counterUsd === undefined ? [] : [`- Cost counter in \`fixer.json\` (what the cost cap sees; includes rehearsals and the report intro): $${d.counterUsd.toFixed(2)}.`]),
    '',
  ];
  return lines.join('\n');
}

// ---- orchestration ----

export type IntroAccess = 'manual' | 'workspace';

export interface ReporterDeps {
  readonly config: Config;
  /** Where the Reporter logs its own events (they are excluded from the stats). */
  readonly runLog: RunLog;
  /** One Tirion call for the intro; undefined (--no-intro) uses the plain template. */
  readonly intro?: (prompt: string, access: IntroAccess) => Promise<TirionResult>;
  /** undefined (--no-issue) writes the file only. */
  readonly issues?: IssueOps;
}

export interface ReporterResult {
  readonly night: string;
  readonly report: NightReport;
  readonly path: string;
  readonly markdown: string;
  readonly introSource: 'tirion' | 'template';
  readonly introRejected?: string;
  readonly introCostUsd: number;
  readonly issue?: PublishedIssue;
  readonly issueError?: string;
}

function emit(deps: ReporterDeps, event: string, detail: unknown): void {
  deps.runLog.log({ step: 'reporter', agent: 'reporter', event, detail });
}

/** Asks Tirion for the intro (manual access first, workspace if that fails), logging each call and its cost. */
async function tirionIntro(deps: ReporterDeps, night: string, stats: NightStats): Promise<{ text?: string; rejected?: string; costUsd: number }> {
  if (deps.intro === undefined) return { costUsd: 0 };
  const prompt = buildIntroPrompt(stats);
  let costUsd = 0;
  let last: TirionResult | undefined;
  for (const access of ['manual', 'workspace'] as const) {
    try {
      last = await deps.intro(prompt, access);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      emit(deps, 'intro_failed', { access, error });
      return { rejected: `Tirion call failed: ${error}`, costUsd };
    }
    const cost = parseSummaryCost(last.stdout) ?? parseSummaryCost(last.stderr);
    if (cost === undefined) emit(deps, 'cost_unparsed', 'no $ amount on the final line; counted as 0');
    else {
      costUsd += cost;
      addCostToState(deps.config.stateDir, night, cost);
    }
    emit(deps, 'tirion', { access, model: deps.config.tirionModel, durationMs: last.durationMs, exitCode: last.exitCode, timedOut: last.timedOut, costUsd: cost ?? 0 });
    if (last.exitCode === 0 || last.timedOut) break;
  }
  if (last === undefined || last.timedOut || last.exitCode !== 0) {
    return { rejected: last?.timedOut === true ? 'Tirion timed out' : `Tirion exited with ${last?.exitCode ?? '?'}`, costUsd };
  }
  const check = validateIntro(last.stdout, stats);
  if (!check.ok) return { rejected: check.reason, costUsd };
  return { text: check.text, costUsd };
}

/** Builds, writes and (optionally) publishes the morning report for one night. Never throws for a gh or Tirion failure. */
export async function runReporter(deps: ReporterDeps, night: string, label: string = REPORT_LOG_LABEL): Promise<ReporterResult> {
  const { config } = deps;
  // Only the official "night" label may touch GitHub, whatever the caller passed in.
  const issues = label === REPORT_LOG_LABEL ? deps.issues : undefined;
  const report = computeReport(readNightEvents(config.runsDir, night, label), loadQueue(config.stateDir), readFixerStateFor(config.stateDir, night), night);
  const intro = await tirionIntro(deps, night, report.stats);
  if (intro.rejected !== undefined) emit(deps, 'intro_rejected', { reason: intro.rejected, usedTemplate: true });
  const markdown = renderReport(report, intro.text ?? plainIntro(report.stats));
  const path = reportPath(config.runsDir, night, label);
  writeReport(path, markdown);
  emit(deps, 'report_written', { night, path, introSource: intro.text === undefined ? 'template' : 'tirion' });
  let issue: PublishedIssue | undefined;
  let issueError: string | undefined;
  if (issues !== undefined) {
    try {
      issue = await publishIssue(issues, night, path);
      emit(deps, `issue_${issue.action}`, { number: issue.number, url: issue.url });
    } catch (err) {
      issueError = err instanceof Error ? err.message : String(err);
      emit(deps, 'issue_failed', { error: issueError });
    }
  }
  return {
    night,
    report,
    path,
    markdown,
    introSource: intro.text === undefined ? 'template' : 'tirion',
    ...(intro.rejected === undefined ? {} : { introRejected: intro.rejected }),
    introCostUsd: Number(intro.costUsd.toFixed(4)),
    ...(issue === undefined ? {} : { issue }),
    ...(issueError === undefined ? {} : { issueError }),
  };
}

export function formatConsole(r: ReporterResult): string {
  const s = r.report.stats;
  const out = [
    `morning report ${r.night}: unattended ${s.unattended} (${s.startedAt} to ${s.endedAt})`,
    `  fixed ${s.fixed}, refused ${s.refused}, already-resolved ${s.alreadyResolved}, skipped ${s.skipped}`,
    `  PRs: ${s.prsReady} ready, ${s.prsNeedYou} need you; omega resumes ${s.omegaResumes}, crashes ${s.omegaCrashes}; window closed: ${s.windowClosed ? 'yes' : 'no'}`,
    `  fixer cost ${s.costText}${r.introCostUsd > 0 ? `; intro cost $${r.introCostUsd.toFixed(2)}` : ''}`,
    `  intro: ${r.introSource}${r.introRejected === undefined ? '' : ` (dropped: ${r.introRejected})`}`,
    `  written to ${r.path}`,
  ];
  if (r.issue !== undefined) out.push(`  issue ${r.issue.action}: ${r.issue.url}`);
  if (r.issueError !== undefined) out.push(`  issue FAILED (report file is still written): ${r.issueError}`);
  return out.join('\n');
}
