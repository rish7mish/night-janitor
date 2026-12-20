import { describe, expect, it } from 'vitest';
import { parseDiffU0 } from '../src/agents/diffguard.js';
import { parseFixArgs, parseNightArgs, parseReportArgs } from '../src/lib/args.js';
import { tirionEnv, toolEnv } from '../src/lib/proc.js';
import { buildPrompt, parseCost, saysNotPresent, tirionArgs } from '../src/lib/tirion.js';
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

describe('tirionArgs', () => {
  const base = { tirionModel: 'haiku', tirionProviderProfile: '' };
  it('unset provider profile adds no flag (current behaviour)', () => {
    expect(tirionArgs(base, 'wt', 'P')).toEqual(['-C', 'wt', '--build-base-model', 'haiku', '--access', 'workspace', '--prompt', 'P']);
  });
  it('a configured profile is passed with --build-provider-profile', () => {
    const args = tirionArgs({ ...base, tirionProviderProfile: 'night-key' }, 'wt', 'P');
    expect(args).toEqual(['-C', 'wt', '--build-base-model', 'haiku', '--build-provider-profile', 'night-key', '--access', 'workspace', '--prompt', 'P']);
  });
  it('a per-call model and access override the defaults', () => {
    const args = tirionArgs(base, 'wt', 'P', { model: 'sonnet', access: 'manual' });
    expect(args).toContain('sonnet');
    expect(args).not.toContain('haiku');
    expect(args[args.indexOf('--access') + 1]).toBe('manual');
  });
});

describe('parseNightArgs and parseReportArgs', () => {
  it('--label defaults to night and is validated', () => {
    const all = ['main', 'test', 'reserve'];
    expect(parseNightArgs([])).toEqual({ label: 'night', phases: all });
    expect(parseNightArgs(['--label', 'rehearsal'])).toEqual({ label: 'rehearsal', phases: all });
    expect(parseNightArgs(['--phases', 'reserve'])).toEqual({ label: 'night', phases: ['reserve'] });
    expect(parseNightArgs(['--phases', 'reserve,main']).phases).toEqual(['main', 'reserve']);
    expect(() => parseNightArgs(['--phases', 'main,bogus'])).toThrow(/--phases/);
    expect(() => parseNightArgs(['--phases'])).toThrow();
    expect(() => parseNightArgs(['--label'])).toThrow();
    expect(() => parseNightArgs(['--label', '../x'])).toThrow(/--label/);
    expect(() => parseNightArgs(['--bogus'])).toThrow();
  });
  it('report flags', () => {
    expect(parseReportArgs([])).toEqual({ noIssue: false, noIntro: false, label: 'night' });
    expect(parseReportArgs(['--date', '2026-12-19', '--no-issue', '--no-intro'])).toEqual({ date: '2026-12-19', noIssue: true, noIntro: true, label: 'night' });
    expect(parseReportArgs(['--label', 'rehearsal'])).toEqual({ noIssue: true, noIntro: false, label: 'rehearsal' });
    expect(() => parseReportArgs(['--label', '../x'])).toThrow(/--label/);
    expect(() => parseReportArgs(['--date', '19-12-2026'])).toThrow(/YYYY-MM-DD/);
    expect(() => parseReportArgs(['--date'])).toThrow();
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

describe('reserve prompt and tiers', () => {
  it('asks for one specific explanatory comment and nothing else', () => {
    const p = buildPrompt({ rule: 'java:S1186', message: 'Add a nested comment', file: 'src/main/A.java', line: 4, snippet: '4: void f() {' });
    expect(p).toContain('intentionally empty');
    expect(p).toContain('exactly ONE short, specific comment');
    expect(p).not.toContain('minimal diff');
    expect(p).toContain('NOT_PRESENT');
  });
  it('reserveTiers classify S108/S1186 SAFE in main and test; the default tiers say NEVER', async () => {
    const { reserveTiers } = await import('../src/config.js');
    const mk = (rule: string, path: string) => ({ key: rule + path, rule, component: `p:${path}`, message: 'm', line: 3 });
    const issues = [mk('java:S108', 'src/main/A.java'), mk('java:S1186', 'src/test/B.java'), mk('java:S125', 'src/main/A.java')];
    const on = classifyAll(issues, { ruleTiers: reserveTiers(), sonarProject: 'p' }, new Set()).map((c) => c.decision.class);
    expect(on).toEqual(['SAFE', 'SAFE', 'NEVER']);
    const off = classifyAll(issues, { ruleTiers: buildTiers(true), sonarProject: 'p' }, new Set()).map((c) => c.decision.class);
    expect(off.slice(0, 2)).toEqual(['NEVER', 'NEVER']);
  });
});
