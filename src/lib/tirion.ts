import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from '@future-agi/omega-core';
import type { Config, Env } from '../config.js';
import { isReserveRule } from '../agents/diffguard.js';
import { tirionEnv } from './proc.js';

export interface TirionResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

export interface TirionCallOptions {
  /** Overrides the configured model for this call (the Fixer uses it for the retry model). */
  readonly model?: string;
  /** Tirion --access level; the Fixer uses the default 'workspace', the Reporter intro 'manual'. */
  readonly access?: 'workspace' | 'manual';
}

export type TirionRunner = (worktree: string, prompt: string, opts?: TirionCallOptions) => Promise<TirionResult>;

/** Tirion command-line arguments for one headless call. The profile flag is only present when one is configured. */
export function tirionArgs(
  config: Pick<Config, 'tirionModel' | 'tirionProviderProfile'>,
  worktree: string,
  prompt: string,
  opts: TirionCallOptions = {},
): string[] {
  const args = ['-C', worktree, '--build-base-model', opts.model ?? config.tirionModel];
  if (config.tirionProviderProfile !== '') args.push('--build-provider-profile', config.tirionProviderProfile);
  args.push('--access', opts.access ?? 'workspace', '--prompt', prompt);
  return args;
}

export interface PromptInput {
  readonly rule: string;
  readonly message: string;
  readonly file: string;
  readonly line: number;
  /** Numbered snippet text, about 7 lines around the issue. */
  readonly snippet: string;
  /** Tail of failing `mvn test` output when this is the retry. */
  readonly failure?: string | undefined;
}

const RESERVE_INSTRUCTIONS = [
  'This is an intentionally empty block or method. Add exactly ONE short, specific comment inside it explaining why it is intentionally empty (what it is for, or why nothing is needed).',
  'Change nothing else: do not modify, remove, re-indent or reformat any existing line, and add no code. Only add a // or /* */ comment on its own new line.',
];

export function buildPrompt(p: PromptInput): string {
  const parts = [
    'Fix exactly one SonarQube issue in this Java 8 project.',
    `Rule: ${p.rule}`,
    `Message: ${p.message}`,
    `File: ${p.file}`,
    `Line: ${p.line}`,
    'Code around the line:',
    p.snippet,
    ...(isReserveRule(p.rule) ? RESERVE_INSTRUCTIONS : ['Fix exactly this issue and change nothing else. Do not reformat or re-indent; minimal diff.']),
    'Do not build, run tests, or commit.',
    'If the issue is not present in the snippet, change nothing and say NOT_PRESENT.',
  ];
  if (p.failure !== undefined) {
    parts.push('Your previous attempt made `mvn test` fail. End of its output:', p.failure, 'Try again without breaking these tests.');
  }
  return parts.join('\n');
}

function lastLines(text: string, n: number): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .slice(-n);
}

/** Cost in USD from Tirion's final line (`$0.12`), or undefined when there is none. */
export function parseCost(output: string): number | undefined {
  const last = lastLines(output, 1)[0];
  if (last === undefined) return undefined;
  const m = /\$\s*(\d+(?:\.\d+)?)/.exec(last);
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

const SUMMARY_LINE = /^tirion: completed in .*\$\s*(\d+(?:\.\d+)?)\s*$/i;

/** True for Tirion's own summary line (`tirion: completed in 12s ... $0.04`). */
export const isTirionSummary = (line: string): boolean => /^tirion: completed in /i.test(line.trim());

/** Cost from Tirion's own summary line only; text the model wrote can never set it. */
export function parseSummaryCost(output: string): number | undefined {
  for (const line of output.split(/\r?\n/).reverse()) {
    const m = SUMMARY_LINE.exec(line.trim());
    if (m?.[1] !== undefined) return Number(m[1]);
  }
  return undefined;
}

/** NOT_PRESENT counts only near the end of the output, so an echoed prompt cannot trigger it. */
export function saysNotPresent(output: string): boolean {
  return lastLines(output, 5).some((l) => /\bNOT_PRESENT\b/.test(l));
}

/** Runs Tirion through Omega's shell subagent in an env-scrubbed LocalSandbox rooted at the worktree. */
export function createTirionRunner(
  config: Pick<Config, 'tirionBin' | 'tirionModel' | 'tirionProviderProfile' | 'tirionTimeoutMs'>,
  parentEnv: Env = process.env,
  safePath?: string,
): TirionRunner {
  const runner = new CommandSubagentRunner();
  return async (worktree, prompt, opts) => {
    const sandbox = new LocalSandbox({
      mode: 'local',
      root: worktree,
      inheritEnv: false,
      env: tirionEnv(parentEnv, safePath),
      tempDirectory: 'shared',
      timeoutMs: config.tirionTimeoutMs,
    });
    const profile = createShellSubagentProfile({
      id: 'tirion',
      name: 'tirion',
      command: config.tirionBin,
      args: tirionArgs(config, worktree, prompt, opts),
      timeoutMs: config.tirionTimeoutMs,
    });
    try {
      // The prompt travels in args only; `task` is a short label because runs keep a preview of it.
      const r = await runner.run({ task: 'fix one sonar issue', profile, sandbox, stdin: '', timeoutMs: config.tirionTimeoutMs });
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, durationMs: r.durationMs };
    } finally {
      await sandbox.dispose();
    }
  };
}
