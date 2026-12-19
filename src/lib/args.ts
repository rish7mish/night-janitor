export interface FixArgs {
  readonly file?: string;
  readonly limit?: number;
  readonly verify?: boolean;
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
