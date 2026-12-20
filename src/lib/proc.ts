import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { win32 } from 'node:path';
import type { Env } from '../config.js';

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface ExecOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env?: Record<string, string>;
  /** Needed on Windows for .cmd programs such as mvn.cmd. Only use with fixed arguments. */
  readonly shell?: boolean;
  /** Windows: pass the arguments to the program exactly as given (cmd.exe /s /c "..." needs its own quotes intact). */
  readonly verbatim?: boolean;
}

export type Exec = (command: string, args: readonly string[], opts: ExecOptions) => Promise<ExecResult>;

const TIRION_ALLOWED = new Set(['PATH', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'TEMP', 'SYSTEMROOT']);
const SECRET_NAME = /^(SONAR_TOKEN|GH_.*|GITHUB_.*)$/i;
const MAX_CAPTURE = 200_000;

function definedEntries(parent: Env): [string, string][] {
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(parent)) {
    if (v !== undefined) out.push([k, v]);
  }
  return out;
}

/** Strict allowlist for Tirion: PATH, LOCALAPPDATA, APPDATA, USERPROFILE, TEMP, SystemRoot, TIRION_*. */
export function tirionEnv(parent: Env, safePath?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of definedEntries(parent)) {
    const upper = k.toUpperCase();
    if (safePath !== undefined && upper === 'PATH') continue;
    if (TIRION_ALLOWED.has(upper) || upper.startsWith('TIRION_')) out[k] = v;
  }
  if (safePath !== undefined) out['PATH'] = safePath;
  return out;
}

/** Parent env for mvn and git, minus SONAR_TOKEN and any GH_ / GITHUB_ variables. */
export function toolEnv(parent: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of definedEntries(parent)) {
    if (!SECRET_NAME.test(k)) out[k] = v;
  }
  return out;
}

/**
 * mvn command by absolute path. On Windows mvn is a .cmd file, so it goes through the absolute cmd.exe with a
 * fixed string around the resolved mvn path (no shell:true, no input).
 */
export function mvnTestCommand(
  mvn: string,
  cmdExe: string | undefined,
  platform: string = process.platform,
  /** Per-issue verify runs offline (`-o -q`); the preflight runs online (`-B test`, which also warms the local repository). */
  offline = true,
): { command: string; args: string[] } {
  const mvnArgs = offline ? ['-o', '-q', '-B', 'test'] : ['-B', 'test'];
  if (platform !== 'win32') return { command: mvn, args: mvnArgs };
  if (cmdExe === undefined) throw new Error('cmd.exe path is required to run mvn on Windows');
  if (/["%&^|<>]/.test(mvn)) throw new Error(`MVN_BIN path contains a character cmd.exe would interpret: ${mvn}`);
  return { command: cmdExe, args: ['/d', '/s', '/c', `""${mvn}" ${mvnArgs.join(' ')}"`] };
}

function killTree(child: ChildProcess): void {
  if (child.pid !== undefined && process.platform === 'win32') {
    const root = process.env['SystemRoot'] ?? process.env['windir'] ?? 'C:\\Windows';
    spawn(win32.join(root, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGKILL');
  }
}

const keepTail = (current: string, chunk: Buffer): string => (current + chunk.toString('utf8')).slice(-MAX_CAPTURE);

/** Real process runner. stdin is closed; only the tail of each stream is kept. */
export const nodeExec: Exec = (command, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(command, [...args], {
      cwd: opts.cwd,
      ...(opts.env === undefined ? {} : { env: opts.env }),
      shell: opts.shell ?? false,
      ...(opts.verbatim === true ? { windowsVerbatimArguments: true } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    child.stdout.on('data', (c: Buffer) => (stdout = keepTail(stdout, c)));
    child.stderr.on('data', (c: Buffer) => (stderr = keepTail(stderr, c)));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, opts.timeoutMs);
    const finish = (exitCode: number, extra: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr: stderr + extra, timedOut });
    };
    child.on('error', (err) => finish(127, err.message));
    child.on('close', (code) => finish(code ?? 1, ''));
  });
