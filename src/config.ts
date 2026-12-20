/** All tunables in one place: env overrides on top of defaults. */
import { RESERVE_RULES } from './agents/diffguard.js';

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
  /** Local "HH:MM": after the first such time following the run's start, no new unit is started. */
  readonly lastUnitStart: string;
  readonly maxCostUsd: number;
  readonly stopFile: string;
  readonly stateDir: string;
  readonly runsDir: string;
  readonly worktreesDir: string;
  readonly verifyPollMs: number;
  readonly verifyTimeoutMs: number;
  readonly gitName: string;
  readonly gitEmail: string;
  /** Program names or absolute paths; resolved to absolute paths once at startup (see lib/bins.ts). */
  readonly tirionBin: string;
  readonly gitBin: string;
  readonly mvnBin: string;
  readonly ghBin: string;
  readonly tirionModel: string;
  /** Model for the retry after a test failure; defaults to tirionModel. */
  readonly tirionRetryModel: string;
  /** Saved Tirion provider profile (separate API-key profile for the night run); '' = Tirion's own default. */
  readonly tirionProviderProfile: string;
  readonly tirionTimeoutMs: number;
  readonly mvnTimeoutMs: number;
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

/** Validates a local "HH:MM" clock time (24h). */
export function clockTime(raw: string | undefined, fallback: string, name: string): string {
  const value = raw === undefined || raw === '' ? fallback : raw;
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error(`${name} must look like HH:MM (24h), got "${value}"`);
  return value;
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

/** Reserve phase tiers: empty-block rules in main and test code. Enabled only for that phase's Scout pass. */
export function reserveTiers(): readonly RuleTier[] {
  return [
    { name: 'reserve-main', rules: [...RESERVE_RULES], pathPrefix: 'src/main/', enabled: true },
    { name: 'reserve-test', rules: [...RESERVE_RULES], pathPrefix: 'src/test/', enabled: true },
  ];
}

export function loadConfig(env: Env = process.env): Config {
  const forkRepo = FORK_REPO;
  assertForkOnly(env['GITHUB_REPO'] ?? forkRepo);
  const tirionModel = env['FIXER_TIRION_MODEL'] || 'sonnet';
  return Object.freeze({
    sonarToken: env['SONAR_TOKEN'] ?? '',
    sonarProject: env['SONAR_PROJECT'] ?? 'rish7mish_joda-time',
    sonarBaseUrl: env['SONAR_BASE_URL'] ?? 'https://sonarcloud.io',
    targetRepoPath: env['TARGET_REPO_PATH'] ?? '',
    forkRepo,
    ruleTiers: buildTiers(env['ENABLE_TEST_TIER'] === 'true'),
    maxPrsPerNight: positiveNumber(env['MAX_PRS_PER_NIGHT'], 150, 'MAX_PRS_PER_NIGHT'),
    lastUnitStart: clockTime(env['NIGHT_LAST_UNIT_START'], '06:30', 'NIGHT_LAST_UNIT_START'),
    maxCostUsd: positiveNumber(env['MAX_COST_USD'], 15, 'MAX_COST_USD'),
    stopFile: env['STOP_FILE'] ?? './STOP',
    stateDir: env['STATE_DIR'] ?? 'state',
    runsDir: env['RUNS_DIR'] ?? 'runs',
    worktreesDir: env['WORKTREES_DIR'] ?? 'worktrees',
    verifyPollMs: positiveNumber(env['VERIFY_POLL_MS'], 30_000, 'VERIFY_POLL_MS'),
    verifyTimeoutMs: positiveNumber(env['VERIFY_TIMEOUT_MS'], 1_200_000, 'VERIFY_TIMEOUT_MS'),
    gitName: env['JANITOR_GIT_NAME'] ?? 'Night Janitor',
    gitEmail: env['JANITOR_GIT_EMAIL'] ?? '159567093+rish7mish@users.noreply.github.com',
    tirionBin: env['FIXER_TIRION_BIN'] || 'tirion',
    gitBin: env['GIT_BIN'] || 'git',
    mvnBin: env['MVN_BIN'] || 'mvn',
    ghBin: env['GH_BIN'] || 'gh',
    tirionModel,
    tirionRetryModel: env['FIXER_TIRION_RETRY_MODEL'] || tirionModel,
    tirionProviderProfile: env['FIXER_TIRION_PROVIDER_PROFILE'] ?? '',
    tirionTimeoutMs: positiveNumber(env['FIXER_TIRION_TIMEOUT_MS'], 180_000, 'FIXER_TIRION_TIMEOUT_MS'),
    mvnTimeoutMs: positiveNumber(env['FIXER_MVN_TIMEOUT_MS'], 600_000, 'FIXER_MVN_TIMEOUT_MS'),
  });
}

/** Fail fast (like SONAR_TOKEN) when the Fixer has no target clone configured. */
export function requireTargetRepo(config: Pick<Config, 'targetRepoPath'>): string {
  if (config.targetRepoPath === '') throw new Error('TARGET_REPO_PATH is not set (put it in .env)');
  return config.targetRepoPath;
}
