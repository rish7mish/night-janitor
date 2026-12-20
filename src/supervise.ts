/**
 * Supervisor: runs `night` as a child process and relaunches it after a retryable failure. Omega resumes from
 * the checkpoint on every relaunch. Exit codes of `night`: 0 done, 1 fatal setup error (no restart), 3 retryable,
 * 4 retryable after an infra error (longer wait); a crash or kill by signal counts as retryable too.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { EXIT_FATAL, EXIT_INFRA, EXIT_OK } from './lib/disk.js';
import { loadFixerState, nightKey } from './lib/fixerstate.js';
import { parseNightArgs } from './lib/args.js';
import { createRunLog } from './lib/runlog.js';

export const MAX_RESTARTS = 6;
export const RESTART_WAIT_MS = 120_000;
export const INFRA_RESTART_WAIT_MS = 600_000;
export const EXIT_INTERRUPTED = 130;

export interface ChildResult {
  readonly code: number | null;
  readonly durationMs: number;
  /** The child logged a passing preflight before it ended. */
  readonly preflightPassed: boolean;
}

/** A child that ended within this long, before a passing preflight, failed during setup. */
export const SETUP_WINDOW_MS = 120_000;

export interface SuperviseDeps {
  /** Runs one `night` child to its end. `code` is null when it was killed by a signal. */
  runChild(): Promise<ChildResult>;
  stopFileExists(): boolean;
  windowOpen(): boolean;
  log(event: string, detail: unknown): void;
  /** Resolves early when the supervisor is interrupted. */
  sleep(ms: number): Promise<void>;
  interrupted(): boolean;
}

/** Returns the supervisor's own exit code. */
export async function supervise(d: SuperviseDeps): Promise<number> {
  let restarts = 0;
  for (;;) {
    const child = await d.runChild();
    const code = child.code;
    if (d.interrupted()) return EXIT_INTERRUPTED; // Ctrl+C: everything stops, no restart
    if (code === EXIT_OK) return EXIT_OK;
    // Windows reports a crash or kill as exit 1 or an odd code, so any non-zero exit restarts, except a fast
    // setup failure (config, usage, missing binary): ended quickly and never got a passing preflight.
    // Exit 4 (infra error, e.g. a failed preflight) is always worth the longer wait.
    if (code !== EXIT_INFRA && child.durationMs < SETUP_WINDOW_MS && !child.preflightPassed) {
      d.log('supervisor_giving_up', { exitCode: code, reason: 'setup failure: exited quickly before a passing preflight' });
      return code ?? EXIT_FATAL;
    }
    const why = d.stopFileExists() ? 'STOP file present' : !d.windowOpen() ? 'window closed' : restarts >= MAX_RESTARTS ? `restart limit ${MAX_RESTARTS} reached` : undefined;
    if (why !== undefined) {
      d.log('supervisor_giving_up', { exitCode: code, reason: why });
      return code ?? EXIT_FATAL;
    }
    restarts++;
    const waitMs = code === EXIT_INFRA ? INFRA_RESTART_WAIT_MS : RESTART_WAIT_MS;
    d.log('supervisor_restart', { exitCode: code, restart: restarts, waitMs });
    await d.sleep(waitMs);
    if (d.interrupted()) return EXIT_INTERRUPTED;
    // Re-check after the wait: someone may have created STOP, or the window may have closed meanwhile.
    if (d.stopFileExists() || !d.windowOpen()) {
      d.log('supervisor_giving_up', { exitCode: code, reason: d.stopFileExists() ? 'STOP file present' : 'window closed' });
      return code ?? EXIT_FATAL;
    }
  }
}

/** Did the run log get a passing `preflight` event at or after `sinceMs`? */
export function preflightPassedSince(logPath: string, sinceMs: number): boolean {
  if (!existsSync(logPath)) return false;
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.includes('"event":"preflight"')) continue;
    try {
      const e = JSON.parse(line) as { ts: string; detail?: { ok?: boolean } };
      if (e.detail?.ok === true && Date.parse(e.ts) >= sinceMs - 1000) return true;
    } catch {
      // torn line
    }
  }
  return false;
}

async function main(): Promise<number> {
  if (existsSync('.env')) loadEnvFile('.env');
  const config = loadConfig();
  const argv = process.argv.slice(2);
  const { label } = parseNightArgs(argv);
  const runLog = createRunLog(config.runsDir, randomUUID(), () => new Date(), label);
  let interrupted = false;
  let child: ChildProcess | undefined;
  let wake: (() => void) | undefined;
  const stop = (): void => {
    interrupted = true;
    child?.kill();
    wake?.();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const indexPath = resolve(dirname(fileURLToPath(import.meta.url)), 'index.ts');
  return supervise({
    runChild: () =>
      new Promise((done) => {
        const started = Date.now();
        const finish = (code: number | null): void =>
          done({ code, durationMs: Date.now() - started, preflightPassed: preflightPassedSince(runLog.path, started) });
        if (interrupted) return finish(null);
        child = spawn(process.execPath, ['--import', 'tsx', indexPath, 'night', ...argv], { stdio: 'inherit', env: process.env, windowsHide: true });
        child.on('error', () => finish(null));
        child.on('exit', (code) => finish(code));
      }),
    stopFileExists: () => existsSync(config.stopFile),
    windowOpen: () => {
      const end = loadFixerState(config.stateDir, nightKey(new Date())).windowEnd;
      return end === undefined || Date.now() < Date.parse(end);
    },
    log: (event, detail) => {
      runLog.log({ step: 'supervisor', agent: 'supervisor', event, detail });
      console.log(`supervisor: ${event} ${JSON.stringify(detail)}`);
    },
    sleep: (ms) =>
      new Promise((r) => {
        const t = setTimeout(r, ms);
        wake = () => {
          clearTimeout(t);
          r();
        };
      }),
    interrupted: () => interrupted,
  });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(EXIT_FATAL);
    },
  );
}
