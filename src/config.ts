/** All tunables in one place: env overrides on top of defaults. */

export const FORK_REPO = 'rish7mish/joda-time';

export interface RuleTier {
  readonly name: string;
  readonly rules: readonly string[];
  /** Repo-relative path prefix a file must be under. */
  readonly pathPrefix: string;
  readonly enabled: boolean;
}

export interface Config {
  readonly sonarToken: string;
  readonly sonarProject: string;
  readonly sonarBaseUrl: string;
  readonly targetRepoPath: string;
  readonly forkRepo: string;
  readonly ruleTiers: readonly RuleTier[];
  readonly maxPrsPerNight: number;
  readonly maxCostUsd: number;
  readonly stopFile: string;
  readonly stateDir: string;
  readonly runsDir: string;
}

export type Env = Readonly<Record<string, string | undefined>>;

/** Throws unless `repo` is exactly the fork. Call before anything that targets a GitHub repo. */
export function assertForkOnly(repo: string): void {
  if (repo !== FORK_REPO) {
    throw new Error(`Refusing to target "${repo}": only ${FORK_REPO} is allowed`);
  }
}

function positiveNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
  return n;
}

export function buildTiers(testTierEnabled: boolean): readonly RuleTier[] {
  return [
    {
      name: 'main',
      rules: ['java:S1125', 'java:S1905', 'java:S1066', 'java:S9439', 'java:S125'],
      pathPrefix: 'src/main/',
      enabled: true,
    },
    {
      name: 'test',
      rules: ['java:S9439', 'java:S1130', 'java:S125'],
      pathPrefix: 'src/test/',
      enabled: testTierEnabled,
    },
  ];
}

export function loadConfig(env: Env = process.env): Config {
  const forkRepo = FORK_REPO;
  assertForkOnly(env['GITHUB_REPO'] ?? forkRepo);
  return Object.freeze({
    sonarToken: env['SONAR_TOKEN'] ?? '',
    sonarProject: env['SONAR_PROJECT'] ?? 'rish7mish_joda-time',
    sonarBaseUrl: env['SONAR_BASE_URL'] ?? 'https://sonarcloud.io',
    targetRepoPath: env['TARGET_REPO_PATH'] ?? '',
    forkRepo,
    ruleTiers: buildTiers(env['ENABLE_TEST_TIER'] === 'true'),
    maxPrsPerNight: positiveNumber(env['MAX_PRS_PER_NIGHT'], 40, 'MAX_PRS_PER_NIGHT'),
    maxCostUsd: positiveNumber(env['MAX_COST_USD'], 10, 'MAX_COST_USD'),
    stopFile: env['STOP_FILE'] ?? './STOP',
    stateDir: env['STATE_DIR'] ?? 'state',
    runsDir: env['RUNS_DIR'] ?? 'runs',
  });
}
