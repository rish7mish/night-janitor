export interface FixArgs {
  readonly file?: string;
  readonly limit?: number;
  readonly verify?: boolean;
}

export interface NightArgs {
  /** Run-log label: runs/<date>-<label>.jsonl. Only 'night' feeds the morning report. */
  readonly label: string;
  /** Phases to run, in order; a short rehearsal can run `reserve` alone. */
  readonly phases: readonly NightPhase[];
}

export type NightPhase = 'main' | 'test' | 'reserve';
export const ALL_PHASES: readonly NightPhase[] = ['main', 'test', 'reserve'];

export const LABEL_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;

/** Parse `--label <name>` (default "night") and `--phases main,test,reserve` (default: all, in that order). */
export function parseNightArgs(argv: readonly string[]): NightArgs {
  let label = 'night';
  let phases: readonly NightPhase[] = ALL_PHASES;
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === '--label' && value !== undefined) {
      if (!LABEL_PATTERN.test(value)) throw new Error(`--label must be lowercase letters, digits and dashes, got "${value}"`);
      label = value;
      i++;
    } else if (argv[i] === '--phases' && value !== undefined) {
      const names = value.split(',').map((p) => p.trim());
      const bad = names.find((p) => !ALL_PHASES.includes(p as NightPhase));
      if (bad !== undefined || names.length === 0) throw new Error(`--phases must be a comma list of main, test, reserve, got "${value}"`);
      phases = ALL_PHASES.filter((p) => names.includes(p));
      i++;
    } else {
      throw new Error(`unknown or incomplete argument "${argv[i] ?? ''}" (usage: night [--label <name>] [--phases main,test,reserve])`);
    }
  }
  return { label, phases };
}

export interface ReportArgs {
  /** Night key (YYYY-MM-DD); undefined = the current night. */
  readonly date?: string;
  readonly noIssue: boolean;
  readonly noIntro: boolean;
  /** Which run-log label to report on; anything but "night" never touches GitHub. */
  readonly label: string;
}

/** Parse `--date <YYYY-MM-DD> [--no-issue] [--no-intro]`. */
export function parseReportArgs(argv: readonly string[]): ReportArgs {
  let date: string | undefined;
  let noIssue = false;
  let noIntro = false;
  let label = 'night';
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === '--label' && value !== undefined) {
      if (!LABEL_PATTERN.test(value)) throw new Error(`--label must be lowercase letters, digits and dashes, got "${value}"`);
      label = value;
      i++;
    } else if (argv[i] === '--date' && value !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) throw new Error(`--date must be YYYY-MM-DD, got "${value}"`);
      date = value;
      i++;
    } else if (argv[i] === '--no-issue') {
      noIssue = true;
    } else if (argv[i] === '--no-intro') {
      noIntro = true;
    } else {
      throw new Error(`unknown or incomplete argument "${argv[i] ?? ''}" (usage: report [--date YYYY-MM-DD] [--label <name>] [--no-issue] [--no-intro])`);
    }
  }
  return { ...(date === undefined ? {} : { date }), noIssue: noIssue || label !== 'night', noIntro, label };
}

/** Parse `--file <path> --limit <n>`. Throws on unknown flags or bad values. */
export function parseFixArgs(argv: readonly string[]): FixArgs {
  let file: string | undefined;
  let limit: number | undefined;
  let verify = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--file' && value !== undefined) {
      file = value.replace(/\\/g, '/');
      i++;
    } else if (flag === '--limit' && value !== undefined) {
      limit = Number(value);
      if (!Number.isInteger(limit) || limit <= 0) throw new Error(`--limit must be a positive integer, got "${value}"`);
      i++;
    } else if (flag === '--verify') {
      verify = true;
    } else {
      throw new Error(`unknown or incomplete argument "${flag ?? ''}" (usage: fix --file <path> --limit <n> [--verify])`);
    }
  }
  return { ...(file === undefined ? {} : { file }), ...(limit === undefined ? {} : { limit }), ...(verify ? { verify } : {}) };
}
