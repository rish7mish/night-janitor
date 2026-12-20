import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mvnTestCommand, nodeExec } from '../src/lib/proc.js';
import { childPath, javaBinDir, resolveBinary, resolveCmdExe, resolveTool, systemDirs, withPath } from '../src/lib/bins.js';
import { loadConfig } from '../src/config.js';
import { tirionEnv } from '../src/lib/proc.js';

const WIN = 'win32';
const files = (...paths: string[]) => (p: string) => paths.includes(p);
const winEnv = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Tools;relative\\dir;;C:\\Git\\cmd' };

describe('resolveBinary', () => {
  it('finds a bare name on the startup PATH with a Windows extension, ignoring relative entries', () => {
    const isFile = files('C:\\Git\\cmd\\git.exe', 'relative\\dir\\git.exe');
    expect(resolveBinary('git', 'git', 'GIT_BIN', ['.exe'], { env: winEnv, platform: WIN, isFile })).toBe('C:\\Git\\cmd\\git.exe');
    expect(() => resolveBinary('git', 'git', 'GIT_BIN', ['.exe'], { env: winEnv, platform: WIN, isFile: files('relative\\dir\\git.exe') })).toThrow(/git not found.*GIT_BIN/);
  });

  it('accepts an absolute override that exists and fails fast when it does not', () => {
    expect(resolveBinary('D:\\x\\tirion.exe', 'tirion', 'FIXER_TIRION_BIN', ['.exe'], { env: winEnv, platform: WIN, isFile: files('D:\\x\\tirion.exe') })).toBe('D:\\x\\tirion.exe');
    expect(() => resolveBinary('D:\\x\\tirion.exe', 'tirion', 'FIXER_TIRION_BIN', ['.exe'], { env: winEnv, platform: WIN, isFile: files() })).toThrow(/FIXER_TIRION_BIN/);
  });

  it('rejects a relative path with directories', () => {
    expect(() => resolveBinary('.\\bin\\git', 'git', 'GIT_BIN', ['.exe'], { env: winEnv, platform: WIN, isFile: files() })).toThrow(/bare command name or an absolute path/);
  });

  it('works on posix too', () => {
    const env = { PATH: '/opt/bin:/usr/bin' };
    expect(resolveBinary('mvn', 'mvn', 'MVN_BIN', [], { env, platform: 'linux', isFile: files('/usr/bin/mvn') })).toBe('/usr/bin/mvn');
  });

  it('mvn resolves to mvn.cmd on Windows', () => {
    const env = { SystemRoot: 'C:\\Windows', Path: 'C:\\m\\bin' };
    expect(resolveTool('mvn', loadConfig({}), { env, platform: WIN, isFile: files('C:\\m\\bin\\mvn.cmd') })).toBe('C:\\m\\bin\\mvn.cmd');
  });

  it('config overrides are used by resolveTool', () => {
    const cfg = loadConfig({ GIT_BIN: 'D:\\g\\git.exe', MVN_BIN: 'D:\\m\\mvn.cmd', FIXER_TIRION_BIN: 'D:\\t\\tirion.exe', GH_BIN: 'D:\\h\\gh.exe' });
    const isFile = files('D:\\g\\git.exe', 'D:\\m\\mvn.cmd', 'D:\\t\\tirion.exe', 'D:\\h\\gh.exe');
    expect(['git', 'mvn', 'tirion', 'gh'].map((t) => resolveTool(t as 'git', cfg, { env: {}, platform: WIN, isFile }))).toEqual([
      'D:\\g\\git.exe',
      'D:\\m\\mvn.cmd',
      'D:\\t\\tirion.exe',
      'D:\\h\\gh.exe',
    ]);
  });
});

describe('system dirs, cmd.exe, java', () => {
  it('System32 comes from SystemRoot; cmd.exe must exist there', () => {
    expect(systemDirs({ env: winEnv, platform: WIN })).toEqual(['C:\\Windows\\System32']);
    expect(resolveCmdExe({ env: winEnv, isFile: files('C:\\Windows\\System32\\cmd.exe') })).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(() => resolveCmdExe({ env: winEnv, isFile: files() })).toThrow(/cmd.exe not found/);
    expect(() => systemDirs({ env: {}, platform: WIN })).toThrow(/SystemRoot/);
  });

  it('java comes from JAVA_HOME\\bin, else from PATH, else a clear error', () => {
    const jh = { ...winEnv, JAVA_HOME: 'C:\\jdk' };
    expect(javaBinDir({ env: jh, platform: WIN, isFile: files('C:\\jdk\\bin\\java.exe') })).toBe('C:\\jdk\\bin');
    expect(() => javaBinDir({ env: jh, platform: WIN, isFile: files() })).toThrow(/JAVA_HOME/);
    expect(javaBinDir({ env: { ...winEnv, PATH: 'C:\\j\\bin' }, platform: WIN, isFile: files('C:\\j\\bin\\java.exe') })).toBe('C:\\j\\bin');
    expect(() => javaBinDir({ env: winEnv, platform: WIN, isFile: files() })).toThrow(/JAVA_HOME is not set/);
  });
});

describe.runIf(process.platform === 'win32')('real cmd.exe spawn of a .cmd in a path with spaces', () => {
  it('runs with verbatim arguments (regression: without them cmd.exe saw escaped quotes and exited 1 in ~20 ms)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nj bin '));
    const script = join(dir, 'fake mvn.cmd');
    writeFileSync(script, '@echo off\r\necho args=%*\r\nexit /b 0\r\n');
    const cmd = mvnTestCommand(script, resolveCmdExe());
    const ok = await nodeExec(cmd.command, cmd.args, { cwd: dir, timeoutMs: 20_000, env: withPath({}, childPath({ binaries: [script] })), verbatim: true });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain('args=-o -q -B test');
    const broken = await nodeExec(cmd.command, cmd.args, { cwd: dir, timeoutMs: 20_000, env: withPath({}, childPath({ binaries: [script] })) });
    expect(broken.exitCode).not.toBe(0);
  });
});

describe('childPath / withPath / tirionEnv', () => {
  it('is built only from the programs\\ directories, System32 and the JVM: never the inherited PATH', () => {
    const isFile = files('C:\\jdk\\bin\\java.exe');
    const env = { ...winEnv, JAVA_HOME: 'C:\\jdk' };
    expect(childPath({ binaries: ['C:\\m\\bin\\mvn.cmd'], java: true, env, platform: WIN, isFile })).toBe('C:\\m\\bin;C:\\Windows\\System32;C:\\jdk\\bin');
    expect(childPath({ binaries: ['C:\\Git\\cmd\\git.exe', 'C:\\Git\\cmd\\x.exe'], env, platform: WIN })).toBe('C:\\Git\\cmd;C:\\Windows\\System32');
    expect(childPath({ binaries: ['C:\\Git\\cmd\\git.exe'], env, platform: WIN })).not.toContain('C:\\Tools');
  });

  it('withPath replaces PATH in any spelling', () => {
    expect(withPath({ Path: 'old', JAVA_HOME: 'j', path: 'older' }, 'new')).toEqual({ JAVA_HOME: 'j', PATH: 'new' });
  });

  it('tirionEnv keeps its allowlist but swaps in the safe PATH', () => {
    const parent = { PATH: '/bad', Path: 'C:\\bad', TEMP: 't', TIRION_HOME: 'h', SONAR_TOKEN: 's', JAVA_HOME: 'j' };
    expect(tirionEnv(parent, 'C:\\good')).toEqual({ TEMP: 't', TIRION_HOME: 'h', PATH: 'C:\\good' });
  });
});
