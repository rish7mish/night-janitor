/**
 * `npm run watch`: a read-only live view of a night's run log (runs/*-night.jsonl), or a replay of a finished one.
 * It only reads: it never writes state, logs or reports. Event names and fields come from real logs
 * (runs/2026-12-20-night.jsonl, runs/2026-12-21-rehearsal.jsonl).
 *
 *   npm run watch                                   follow the newest runs/*-night.jsonl
 *   npm run watch -- --file runs/x.jsonl            follow a given log
 *   npm run watch -- --replay runs/x.jsonl --speed 600
 *   npm run watch -- --no-emoji
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeReport } from './agents/reporter.js';
import type { RunLogEntry } from './lib/runlog.js';
import { nightKey } from './lib/fixerstate.js';
import type { FixerState } from './lib/fixerstate.js';
import { readFixerStateFor } from './lib/reportio.js';

export type LogEvent = RunLogEntry;

/** Running totals for the replay status line; `formatEvent` keeps them up to date. */
export interface WatchState {
  startMs: number | undefined;
  nowMs: number | undefined;
  /** Events seen so far (after the phase filter); the status line is the Reporter's own count over them. */
  readonly events: LogEvent[];
  /** Only these phases are shown and counted (undefined = all). Events before the first phase_start always count. */
  phases: ReadonlySet<string> | undefined;
  phase: string | undefined;
  /** Directory of fixer.json, read-only, as the Reporter does (it tops PR verdicts up from it); undefined = log only. */
  readonly stateDir: string | undefined;
  /** fixer.json for the night of the first event, loaded once. */
  fixer?: { readonly night: string; readonly state: FixerState | undefined };
  /** issue key -> file, remembered from issue_start (issue_outcome carries no file). */
  readonly files: Map<string, string>;
  /** issue key -> rule (without the language prefix), from issue_start. */
  readonly rules: Map<string, string>;
}

export interface FormatOptions {
  readonly emoji: boolean;
  readonly color: boolean;
  /** Renders the local time; tests inject a fixed one. */
  readonly time?: (ms: number) => string;
}

export function newState(phases?: readonly string[], stateDir?: string): WatchState {
  return { stateDir, startMs: undefined, nowMs: undefined, events: [], phases: phases === undefined ? undefined : new Set(phases), phase: undefined, files: new Map(), rules: new Map() };
}

const ICONS: Readonly<Record<string, readonly [string, string]>> = {
  phase: ['🌙', '[phase]'],
  scout: ['🔎', '[scout]'],
  fixed: ['✅', '[fixed]'],
  tests: ['🧪', '[tests]'],
  guard: ['🛡️', '[guard]'],
  pr: ['🔀', '[pr]'],
  gate: ['🟢', '[gate]'],
  gateBad: ['🟡', '[gate]'],
  followUp: ['🔁', '[follow-up]'],
  verdict: ['📦', '[unit]'],
  restart: ['💥', '[restart]'],
  resume: ['⏯️', '[resume]'],
  stopped: ['🛑', '[stopped]'],
  report: ['📰', '[report]'],
  window: ['⏰', '[window]'],
};

const ANSI: Readonly<Record<string, string>> = { red: '31', green: '32', yellow: '33', cyan: '36', magenta: '35', blue: '34', dim: '2' };

const COLOR_OF: Readonly<Record<string, string>> = {
  phase: 'cyan', scout: 'blue', fixed: 'green', tests: 'green', guard: 'yellow', pr: 'magenta', gate: 'green', gateBad: 'yellow',
  followUp: 'cyan', verdict: 'blue', restart: 'red', resume: 'cyan', stopped: 'red', report: 'green', window: 'yellow',
};

const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const baseName = (p: string): string => p.split(/[\\/]/).pop() ?? p;
const short = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Parses one log line; undefined for blank or malformed lines (a half-written tail line, say). */
export function parseLine(line: string): LogEvent | undefined {
  if (line.trim() === '') return undefined;
  try {
    const v = JSON.parse(line) as unknown;
    const o = obj(v);
    return typeof o['ts'] === 'string' && typeof o['event'] === 'string' ? (o as unknown as LogEvent) : undefined;
  } catch {
    return undefined;
  }
}

const localTime = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

interface Line {
  readonly kind: string;
  readonly text: string;
}

/** The (kind, text) a meaningful event prints, or undefined for noise. Also updates the totals. */
function describe(ev: LogEvent, st: WatchState): Line | undefined {
  const d = obj(ev.detail);
  switch (ev.event) {
    case 'phase_start':
      return { kind: 'phase', text: `phase ${str(d['phase']) ?? '?'} starts` };
    case 'fetched':
      return { kind: 'scout', text: `fetched ${num(d['count']) ?? '?'} open issues` };
    case 'queue_saved': {
      const t = obj(d['totals']);
      return { kind: 'scout', text: `queue ${num(d['entries']) ?? '?'} entries, ${num(d['workUnits']) ?? '?'} work units (SAFE ${num(t['SAFE']) ?? '?'}, RISKY ${num(t['RISKY']) ?? '?'}, NEVER ${num(t['NEVER']) ?? '?'})` };
    }
    case 'plan_saved':
      return { kind: 'scout', text: `plan ${str(d['phase']) ?? ''}: ${num(d['units']) ?? '?'} units`.replace('plan :', 'plan:') };
    case 'issue_start': {
      if (ev.issueKey !== undefined && str(d['file']) !== undefined) st.files.set(ev.issueKey, str(d['file']) as string);
      if (ev.issueKey !== undefined && str(d['rule']) !== undefined) st.rules.set(ev.issueKey, (str(d['rule']) as string).replace('java:', ''));
      return undefined;
    }
    case 'issue_outcome': {
      const cost = num(d['costUsd']);
      if (d['outcome'] !== 'done') return undefined; // refusals show up as diff_guard rejects
      const file = ev.issueKey === undefined ? undefined : st.files.get(ev.issueKey);
      const secs = num(d['durationMs']);
      const rule = ev.issueKey === undefined ? undefined : st.rules.get(ev.issueKey);
      const bits = [rule, file === undefined ? undefined : baseName(file), secs === undefined ? undefined : `${(secs / 1000).toFixed(0)}s`, cost === undefined ? undefined : `$${cost.toFixed(4)}`];
      return { kind: 'fixed', text: `fixed ${bits.filter((b) => b !== undefined).join(' · ')}` };
    }
    case 'test_count':
      return { kind: 'tests', text: `tests passed: ${num(d['count']) ?? '?'}` };
    case 'diff_guard': {
      if (d['verdict'] !== 'reject') return undefined;
      return { kind: 'guard', text: `declined: ${short(str(d['reason']) ?? 'rejected', 70)}` };
    }
    case 'pr_created':
    case 'pr_reused': {
      const pr = num(d['pr']);
      return { kind: 'pr', text: `PR #${pr ?? '?'} ${ev.event === 'pr_created' ? 'created' : 'reused'}` };
    }
    case 'gate_result': {
      const pr = num(d['pr']);
      if (d['gate'] === 'OK' && (num(d['newIssues']) ?? 0) === 0) return { kind: 'gate', text: `gate OK, PR #${pr ?? '?'}` };
      return { kind: 'gateBad', text: `gate ${str(d['gate']) ?? '?'}, PR #${pr ?? '?'}, ${num(d['newIssues']) ?? '?'} new issue(s)` };
    }
    case 'follow_up_start': {
      const issues = Array.isArray(d['issues']) ? d['issues'].join(', ') : '';
      return { kind: 'followUp', text: `follow-up starts, PR #${num(d['pr']) ?? '?'}: ${issues}` };
    }
    case 'follow_up_result':
      return { kind: 'followUp', text: `follow-up ${str(d['outcome']) ?? '?'}, PR #${num(d['pr']) ?? '?'}, ${num(d['rounds']) ?? '?'} round(s), ${num(d['fixed']) ?? '?'} fixed` };
    case 'unit_verdict': {
      const file = str(d['file']);
      return { kind: 'verdict', text: `${file === undefined ? '?' : baseName(file)}: ${str(d['status']) ?? '?'}${num(d['pr']) === undefined ? '' : ` (PR #${num(d['pr'])})`}` };
    }
    case 'supervisor_restart':
      return { kind: 'restart', text: `supervisor restart #${num(d['restart']) ?? '?'} (exit ${num(d['exitCode']) ?? '?'}, wait ${Math.round((num(d['waitMs']) ?? 0) / 1000)}s)` };
    case 'omega_resume':
      return { kind: 'resume', text: `Omega resume from superstep ${num(d['superstep']) ?? '?'}${str(d['phase']) === undefined ? '' : ` (${str(d['phase'])})`}` };
    case 'stopped': {
      return { kind: 'stopped', text: `stopped: ${str(d['reason']) ?? (typeof ev.detail === 'string' ? short(ev.detail, 60) : '?')}` };
    }
    case 'report_written':
      return { kind: 'report', text: `report written: ${baseName(str(d['path']) ?? '?')}` };
    case 'window_closed':
      return { kind: 'window', text: `window closed${str(d['phase']) === undefined ? '' : ` (${str(d['phase'])})`}` };
    default:
      return undefined;
  }
}

/**
 * One compact line for a meaningful event (time, icon, text), or undefined for noise (classified, omega_step_*,
 * checkpoints, sonar_wait polls, unit_skipped, ...). Updates the running totals in `st`.
 */
export function formatEvent(ev: LogEvent, st: WatchState, opts: FormatOptions): string | undefined {
  if (ev.event === 'phase_start') {
    const p = str(obj(ev.detail)['phase']);
    if (p !== undefined) st.phase = p;
  }
  if (st.phases !== undefined && st.phase !== undefined && !st.phases.has(st.phase)) return undefined;
  st.events.push(ev);
  const ms = Date.parse(ev.ts);
  if (!Number.isNaN(ms)) {
    st.startMs ??= ms;
    st.nowMs = ms;
  }
  const line = describe(ev, st);
  if (line === undefined) return undefined;
  const [emoji, plain] = ICONS[line.kind] ?? ['•', '[?]'];
  const time = (opts.time ?? localTime)(Number.isNaN(ms) ? Date.now() : ms);
  const icon = opts.emoji ? emoji : plain;
  const body = `${time} ${icon} ${line.text}`;
  const code = ANSI[COLOR_OF[line.kind] ?? ''];
  return opts.color && code !== undefined ? `\u001b[${code}m${body}\u001b[0m` : body;
}

/**
 * "elapsed 1h02m | fixed 12 | PRs 3 | declined 4 | $0.05" for the replay's bottom line. The numbers are the Reporter's
 * (computeReport over the events seen, without queue or fixer.json): fixed, PRs ready, refusals, cost.
 */
export function statusLine(st: WatchState): string {
  const night = st.startMs === undefined ? '' : nightKey(new Date(st.startMs));
  if (st.stateDir !== undefined && st.startMs !== undefined && st.fixer?.night !== night) {
    st.fixer = { night, state: readFixerStateFor(st.stateDir, night) };
  }
  const { stats } = computeReport(st.events, [], st.fixer?.state, night);
  const secs = st.startMs === undefined || st.nowMs === undefined ? 0 : Math.max(0, Math.round((st.nowMs - st.startMs) / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const elapsed = `${h}h${String(m).padStart(2, '0')}m`;
  return `elapsed ${elapsed} | fixed ${stats.fixed} | PRs ${stats.prsReady} | declined ${stats.refused} | ${stats.costText}`;
}

export interface WatchArgs {
  readonly file?: string;
  readonly replay?: string;
  readonly speed: number;
  readonly emoji: boolean;
  readonly fromStart: boolean;
  readonly dir: string;
  readonly phases?: readonly string[];
  readonly stateDir: string;
}

export function parseArgs(argv: readonly string[]): WatchArgs {
  let file: string | undefined;
  let replay: string | undefined;
  let speed = 600;
  let emoji = true;
  let fromStart = false;
  let dir = 'runs';
  let stateDir = 'state';
  let phases: string[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file') file = argv[++i];
    else if (a === '--replay') replay = argv[++i];
    else if (a === '--speed') speed = Number(argv[++i]);
    else if (a === '--dir') dir = argv[++i] ?? dir;
    else if (a === '--state-dir') stateDir = argv[++i] ?? stateDir;
    else if (a === '--phases') {
      phases = (argv[++i] ?? '').split(',').map((p) => p.trim()).filter((p) => p !== '');
      if (phases.length === 0 || phases.some((p) => !['main', 'test', 'reserve'].includes(p))) throw new Error('--phases takes main, test and/or reserve, comma-separated');
    } else if (a === '--no-emoji') emoji = false;
    else if (a === '--from-start') fromStart = true;
    else throw new Error(`unknown argument: ${a ?? ''}`);
  }
  if (!Number.isFinite(speed) || speed <= 0) throw new Error('--speed must be a positive number');
  return { ...(file === undefined ? {} : { file }), ...(replay === undefined ? {} : { replay }), speed, emoji, fromStart, dir, stateDir, ...(phases === undefined ? {} : { phases }) };
}

/** The newest runs/*-night.jsonl by file name (names start with the date). */
export function newestNightLog(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  const names = readdirSync(dir).filter((n) => n.endsWith('-night.jsonl')).sort();
  const last = names[names.length - 1];
  return last === undefined ? undefined : join(dir, last);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const MAX_REPLAY_PAUSE_MS = 3000;

async function replay(path: string, args: WatchArgs): Promise<void> {
  const tty = process.stdout.isTTY === true;
  const opts: FormatOptions = { emoji: args.emoji, color: process.env['NO_COLOR'] === undefined };
  const st = newState(args.phases, args.stateDir);
  const events = readFileSync(path, 'utf8').split('\n').map(parseLine).filter((e): e is LogEvent => e !== undefined);
  let prev: number | undefined;
  let lastStatus = 0;
  const status = (force = false): void => {
    // The line recounts every event seen, so redraw at most every 300 ms.
    if (!tty || (!force && Date.now() - lastStatus < 300)) return;
    lastStatus = Date.now();
    process.stdout.write(`\r\u001b[2K\u001b[2m${statusLine(st)}\u001b[0m`);
  };
  for (const ev of events) {
    const ms = Date.parse(ev.ts);
    const out = formatEvent(ev, st, opts);
    if (out === undefined) continue;
    if (prev !== undefined && !Number.isNaN(ms)) await sleep(Math.min(MAX_REPLAY_PAUSE_MS, Math.max(0, (ms - prev) / args.speed)));
    if (!Number.isNaN(ms)) prev = ms;
    if (tty) process.stdout.write('\r\u001b[2K');
    process.stdout.write(`${out}\n`);
    status();
  }
  if (!tty) process.stdout.write(`${statusLine(st)}\n`);
  else {
    status(true);
    process.stdout.write('\n');
  }
}

async function follow(path: string, args: WatchArgs): Promise<void> {
  const opts: FormatOptions = { emoji: args.emoji, color: process.env['NO_COLOR'] === undefined };
  const st = newState(args.phases, args.stateDir);
  console.log(`watching ${path}${args.fromStart ? ' (from the start)' : ''} - Ctrl+C to quit`);
  let offset = args.fromStart ? 0 : statSync(path).size;
  let rest = '';
  for (;;) {
    const fd = openSync(path, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size < offset) offset = 0; // the file was replaced
      if (size > offset) {
        const buf = Buffer.alloc(size - offset);
        readSync(fd, buf, 0, buf.length, offset);
        offset = size;
        const lines = (rest + buf.toString('utf8')).split('\n');
        rest = lines.pop() ?? '';
        for (const l of lines) {
          const ev = parseLine(l);
          const out = ev === undefined ? undefined : formatEvent(ev, st, opts);
          if (out !== undefined) console.log(out);
        }
      }
    } finally {
      closeSync(fd);
    }
    await sleep(1000);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.replay !== undefined) {
    if (!existsSync(args.replay)) throw new Error(`no such log: ${args.replay}`);
    await replay(args.replay, args);
    return;
  }
  const path = args.file ?? newestNightLog(args.dir);
  if (path === undefined || !existsSync(path)) throw new Error(`no night log found in ${args.dir}/ (use --file <path>)`);
  await follow(path, args);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main().catch((err: unknown) => {
    console.error(`watch: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
