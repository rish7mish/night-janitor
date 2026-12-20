import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FORK_REPO, assertForkOnly, loadConfig } from '../src/config.js';
import { createRunLog } from '../src/lib/runlog.js';
import { SonarClient } from '../src/lib/sonar.js';
import type { FetchFn } from '../src/lib/sonar.js';

function res(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}
const noSleep = async (): Promise<void> => undefined;
const iss = (key: string) => ({ key, rule: 'java:S1125', component: 'p:a', message: 'm' });

describe('config', () => {
  it('assertForkOnly throws for another repo', () => {
    expect(() => assertForkOnly('someone/else')).toThrow();
    expect(() => assertForkOnly(FORK_REPO)).not.toThrow();
  });
  it('loadConfig rejects a foreign GITHUB_REPO and defaults the test tier off', () => {
    expect(() => loadConfig({ GITHUB_REPO: 'x/y' })).toThrow();
    const c = loadConfig({});
    expect(c.ruleTiers.find((t) => t.name === 'test')?.enabled).toBe(false);
    expect(c.maxPrsPerNight).toBe(150);
    expect(c.maxCostUsd).toBe(15);
    expect(c.lastUnitStart).toBe('06:30');
  });
  it('retry model defaults to the main model; provider profile is optional', () => {
    const d = loadConfig({});
    expect(d.tirionRetryModel).toBe(d.tirionModel);
    expect(d.tirionProviderProfile).toBe('');
    const c = loadConfig({ FIXER_TIRION_MODEL: 'haiku', FIXER_TIRION_RETRY_MODEL: 'sonnet', FIXER_TIRION_PROVIDER_PROFILE: 'night' });
    expect([c.tirionModel, c.tirionRetryModel, c.tirionProviderProfile]).toEqual(['haiku', 'sonnet', 'night']);
    expect(loadConfig({ FIXER_TIRION_MODEL: 'haiku' }).tirionRetryModel).toBe('haiku');
  });
  it('NIGHT_LAST_UNIT_START must be HH:MM', () => {
    expect(loadConfig({ NIGHT_LAST_UNIT_START: '5:45' }).lastUnitStart).toBe('5:45');
    expect(() => loadConfig({ NIGHT_LAST_UNIT_START: '25:00' })).toThrow(/HH:MM/);
    expect(() => loadConfig({ NIGHT_LAST_UNIT_START: 'late' })).toThrow(/HH:MM/);
  });
});

describe('runlog', () => {
  it('appends one JSON line per event and never rewrites', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nj-'));
    const clock = () => new Date('2026-03-04T05:06:07.000Z');
    const log = createRunLog(dir, 'run1', clock);
    log.log({ step: 's', agent: 'a', event: 'e1', issueKey: 'K', detail: { x: 1 } });
    log.log({ step: 's', agent: 'a', event: 'e2' });
    expect(log.path.endsWith('2026-03-04-night.jsonl')).toBe(true);
    const lines = readFileSync(log.path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(first).toMatchObject({ ts: '2026-03-04T05:06:07.000Z', runId: 'run1', event: 'e1', issueKey: 'K' });
    expect(typeof first['pid']).toBe('number');
    const second = JSON.parse(lines[1] ?? '') as Record<string, unknown>;
    expect('issueKey' in second).toBe(false);
  });

  it('names dry-run logs <date>-scout-dryrun.jsonl', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nj-'));
    const log = createRunLog(dir, 'r', () => new Date('2026-03-04T00:00:00.000Z'), 'scout-dryrun');
    expect(log.path.endsWith('2026-03-04-scout-dryrun.jsonl')).toBe(true);
  });
});

describe('SonarClient', () => {
  it('paginates and sends the Bearer header', async () => {
    const seen: string[] = [];
    let auth = '';
    const fetchFn: FetchFn = async (url, init) => {
      seen.push(url);
      auth = init.headers['Authorization'] ?? '';
      const p = Number(new URL(url).searchParams.get('p'));
      return res(200, { total: 3, p, ps: 2, issues: p === 1 ? [iss('a'), iss('b')] : [iss('c')] });
    };
    const c = new SonarClient({ baseUrl: 'https://s', token: 'T', fetchFn, sleep: noSleep, pageSize: 2 });
    const all = await c.fetchAllOpenIssues('p');
    expect(all.map((i) => i.key)).toEqual(['a', 'b', 'c']);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('resolved=false');
    expect(auth).toBe('Bearer T');
  });

  it('retries 429/5xx then succeeds', async () => {
    const codes = [429, 503];
    const fetchFn: FetchFn = async () => {
      const code = codes.shift();
      return code === undefined ? res(200, { total: 1, p: 1, ps: 500, issues: [iss('a')] }) : res(code, {});
    };
    const c = new SonarClient({ baseUrl: 'https://s', token: 'T', fetchFn, sleep: noSleep });
    expect(await c.fetchAllOpenIssues('p')).toHaveLength(1);
  });

  it('retries network errors and gives up on 4xx', async () => {
    let n = 0;
    const flaky: FetchFn = async () => {
      if (n++ === 0) throw new Error('net');
      return res(200, { total: 0, p: 1, ps: 500, issues: [] });
    };
    const ok = new SonarClient({ baseUrl: 'https://s', token: 'T', fetchFn: flaky, sleep: noSleep });
    expect(await ok.fetchAllOpenIssues('p')).toEqual([]);
    const bad = new SonarClient({ baseUrl: 'https://s', token: 'T', fetchFn: async () => res(401, {}), sleep: noSleep });
    await expect(bad.fetchAllOpenIssues('p')).rejects.toThrow(/401/);
  });
});
