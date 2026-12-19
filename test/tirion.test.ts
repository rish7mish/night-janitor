import { describe, expect, it } from 'vitest';
import { parseDiffU0 } from '../src/agents/diffguard.js';
import { parseFixArgs } from '../src/lib/args.js';
import { tirionEnv, toolEnv } from '../src/lib/proc.js';
import { buildPrompt, parseCost, saysNotPresent } from '../src/lib/tirion.js';
import { countNeverByRule, classifyAll } from '../src/agents/scout.js';
import { buildTiers } from '../src/config.js';

describe('parseCost', () => {
  it('reads the amount on the final line', () => {
    expect(parseCost('did stuff\n$0.12')).toBe(0.12);
    expect(parseCost('done\nCost: $1.5 (3 turns)\n\n')).toBe(1.5);
  });
  it('ignores amounts that are not on the final line', () => {
    expect(parseCost('$0.50 so far\nfinished')).toBeUndefined();
  });
  it('returns undefined for empty or cost-free output', () => {
    expect(parseCost('')).toBeUndefined();
    expect(parseCost('all good')).toBeUndefined();
  });
});

describe('saysNotPresent', () => {
  it('detects NOT_PRESENT near the end only', () => {
    expect(saysNotPresent('thinking\nNOT_PRESENT\n$0.01')).toBe(true);
    const echoed = ['NOT_PRESENT', 'a', 'b', 'c', 'd', 'e', 'f'].join('\n');
    expect(saysNotPresent(echoed)).toBe(false);
  });
});

describe('buildPrompt', () => {
  const base = { rule: 'java:S1905', message: 'Remove cast', file: 'src/main/A.java', line: 412, snippet: '412: x' };
  it('has the issue metadata and the required instructions', () => {
    const p = buildPrompt(base);
    for (const s of ['java:S1905', 'Remove cast', 'src/main/A.java', '412', 'NOT_PRESENT', 'Do not reformat or re-indent; minimal diff']) {
      expect(p).toContain(s);
    }
    expect(p).toContain('Do not build, run tests, or commit');
    expect(p).not.toContain('previous attempt');
  });
  it('appends failing test output on retry', () => {
    expect(buildPrompt({ ...base, failure: 'FAILED testX' })).toContain('FAILED testX');
  });
});

describe('environments', () => {
  const parent = {
    PATH: '/bin',
    Path: 'C:\\x',
    LOCALAPPDATA: 'l',
    APPDATA: 'a',
    USERPROFILE: 'u',
    TEMP: 't',
    SystemRoot: 'C:\\Windows',
    TIRION_HOME: 'h',
    SONAR_TOKEN: 'secret',
    GH_TOKEN: 'secret',
    github_pat: 'secret',
    GITHUB_TOKEN: 'secret',
    JAVA_HOME: 'j',
    PATHEXT: '.CMD',
    ComSpec: 'cmd.exe',
  };
  it('tirion gets only the allowlist', () => {
    const env = tirionEnv(parent);
    expect(Object.keys(env).sort()).toEqual(
      ['APPDATA', 'LOCALAPPDATA', 'PATH', 'Path', 'SystemRoot', 'TEMP', 'TIRION_HOME', 'USERPROFILE'].sort(),
    );
    expect(JSON.stringify(env)).not.toContain('secret');
  });
  it('mvn and git get the parent env minus SONAR_TOKEN, GH_ and GITHUB_', () => {
    const env = toolEnv(parent);
    expect(env['JAVA_HOME']).toBe('j');
    expect(env['PATHEXT']).toBe('.CMD');
    expect(env['ComSpec']).toBe('cmd.exe');
    expect(JSON.stringify(env)).not.toContain('secret');
  });
});

describe('parseFixArgs', () => {
  it('parses --file and --limit', () => {
    expect(parseFixArgs(['--file', 'src\\main\\A.java', '--limit', '2'])).toEqual({ file: 'src/main/A.java', limit: 2 });
    expect(parseFixArgs([])).toEqual({});
  });
  it('rejects bad input', () => {
    expect(() => parseFixArgs(['--limit', '0'])).toThrow();
    expect(() => parseFixArgs(['--bogus'])).toThrow();
    expect(() => parseFixArgs(['--file'])).toThrow();
  });
});

describe('scout NEVER summary', () => {
  it('counts NEVER decisions per rule', () => {
    const P = 'p';
    const mk = (key: string, rule: string, path: string) => ({ key, rule, component: `${P}:${path}`, message: 'm', line: 1 });
    const classified = classifyAll(
      [mk('1', 'java:S108', 'src/main/A.java'), mk('2', 'java:S108', 'src/main/B.java'), mk('3', 'java:S1125', 'src/test/T.java'), mk('4', 'java:S1125', 'src/main/A.java')],
      { ruleTiers: buildTiers(false), sonarProject: P },
      new Set(),
    );
    expect(countNeverByRule(classified)).toEqual({ 'java:S108': 2, 'java:S1125': 1 });
  });
});

describe('parseDiffU0 empty', () => {
  it('returns nothing for an empty diff', () => {
    expect(parseDiffU0('')).toEqual([]);
  });
});
