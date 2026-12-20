/**
 * Absolute-path resolution for every program the janitor spawns (SonarQube S4036). Programs are looked up once
 * at startup; children are spawned by absolute path and get a PATH built only from the directories of those
 * resolved programs plus the system directory, never the inherited PATH.
 */
import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type { Config, Env } from '../config.js';

export type Tool = 'tirion' | 'git' | 'mvn' | 'gh';

interface ToolSpec {
  readonly key: 'tirionBin' | 'gitBin' | 'mvnBin' | 'ghBin';
  readonly envName: string;
  /** Windows extensions tried for a bare name, in order (spawn without a shell cannot run .cmd unless it is mvn via cmd.exe). */
  readonly exts: readonly string[];
}

const TOOLS: Readonly<Record<Tool, ToolSpec>> = {
  tirion: { key: 'tirionBin', envName: 'FIXER_TIRION_BIN', exts: ['.exe'] },
  git: { key: 'gitBin', envName: 'GIT_BIN', exts: ['.exe'] },
  mvn: { key: 'mvnBin', envName: 'MVN_BIN', exts: ['.cmd', '.bat', '.exe'] },
  gh: { key: 'ghBin', envName: 'GH_BIN', exts: ['.exe'] },
};

export interface ResolveOptions {
  readonly env?: Env;
  readonly platform?: string;
  /** Test seam: is this path an existing file? */
  readonly isFile?: (path: string) => boolean;
}

const realIsFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const pathApi = (platform: string) => (platform === 'win32' ? win32 : posix);

function envValue(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

function candidates(base: string, exts: readonly string[], platform: string): string[] {
  if (platform !== 'win32' || win32.extname(base) !== '') return [base];
  return exts.map((e) => `${base}${e}`);
}

/** Only absolute PATH entries count: an empty or relative entry would mean "the current directory". */
function searchDirs(env: Env, platform: string): string[] {
  const p = pathApi(platform);
  return (envValue(env, 'PATH') ?? '').split(p.delimiter).filter((d) => p.isAbsolute(d));
}

/** An absolute path to an existing file; a bare name is searched on the startup PATH. Throws a clear message otherwise. */
export function resolveBinary(spec: string, label: string, envName: string, exts: readonly string[], o: ResolveOptions = {}): string {
  const platform = o.platform ?? process.platform;
  const isFile = o.isFile ?? realIsFile;
  const p = pathApi(platform);
  const hint = `set ${envName} to its absolute path`;
  if (p.isAbsolute(spec)) {
    const hit = candidates(spec, exts, platform).find(isFile);
    if (hit === undefined) throw new Error(`${label} not found: "${spec}" is not an existing file (${hint})`);
    return hit;
  }
  if (/[\\/]/.test(spec)) throw new Error(`${label}: "${spec}" must be a bare command name or an absolute path (${hint})`);
  for (const dir of searchDirs(o.env ?? process.env, platform)) {
    const hit = candidates(p.join(dir, spec), exts, platform).find(isFile);
    if (hit !== undefined) return hit;
  }
  throw new Error(`${label} not found: "${spec}" is not on PATH (${hint})`);
}

/** Resolves one of the configured programs (config value = bare name or absolute path). */
export function resolveTool(tool: Tool, config: Pick<Config, 'tirionBin' | 'gitBin' | 'mvnBin' | 'ghBin'>, o: ResolveOptions = {}): string {
  const spec = TOOLS[tool];
  return resolveBinary(config[spec.key], tool, spec.envName, spec.exts, o);
}

/** Fixed system directories: %SystemRoot%\System32 on Windows, /usr/bin and /bin elsewhere. */
export function systemDirs(o: ResolveOptions = {}): string[] {
  const platform = o.platform ?? process.platform;
  if (platform !== 'win32') return ['/usr/bin', '/bin'];
  const root = envValue(o.env ?? process.env, 'SystemRoot') ?? envValue(o.env ?? process.env, 'windir');
  if (root === undefined || !win32.isAbsolute(root)) throw new Error('SystemRoot is not set to an absolute path; cannot locate System32');
  return [win32.join(root, 'System32')];
}

/** %SystemRoot%\System32\cmd.exe (Windows only), which must exist. */
export function resolveCmdExe(o: ResolveOptions = {}): string {
  const path = win32.join(systemDirs({ ...o, platform: 'win32' })[0] ?? '', 'cmd.exe');
  if (!(o.isFile ?? realIsFile)(path)) throw new Error(`cmd.exe not found at ${path}`);
  return path;
}

/** Directory of the JVM mvn needs: JAVA_HOME\bin, else the directory of java on the startup PATH. */
export function javaBinDir(o: ResolveOptions = {}): string {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const p = pathApi(platform);
  const exe = platform === 'win32' ? 'java.exe' : 'java';
  const home = envValue(env, 'JAVA_HOME');
  if (home !== undefined && home !== '') {
    const bin = p.join(home, 'bin');
    if (!(o.isFile ?? realIsFile)(p.join(bin, exe))) throw new Error(`JAVA_HOME is set to "${home}" but ${p.join(bin, exe)} does not exist`);
    return bin;
  }
  try {
    return p.dirname(resolveBinary('java', 'java', 'JAVA_HOME', ['.exe'], o));
  } catch {
    throw new Error('mvn needs a JVM: JAVA_HOME is not set and java is not on PATH (set JAVA_HOME)');
  }
}

export interface ChildPathOptions extends ResolveOptions {
  /** Absolute paths of the programs this child may use. */
  readonly binaries: readonly string[];
  /** Add the JVM directory (for mvn). */
  readonly java?: boolean;
}

/** PATH for a child: directories of its resolved programs, the system directory and optionally the JVM; nothing inherited. */
export function childPath(opts: ChildPathOptions): string {
  const p = pathApi(opts.platform ?? process.platform);
  const dirs = [...opts.binaries.map((b) => p.dirname(b)), ...systemDirs(opts), ...(opts.java === true ? [javaBinDir(opts)] : [])];
  return [...new Set(dirs)].join(p.delimiter);
}

/** Copy of `env` whose PATH (any spelling) is replaced by `path`. */
export function withPath(env: Readonly<Record<string, string>>, path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() !== 'PATH') out[k] = v;
  }
  out['PATH'] = path;
  return out;
}
