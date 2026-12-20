import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanTarget, exitCodeForStatus, freeDiskGb } from '../src/lib/disk.js';
import { INFRA_RESTART_WAIT_MS, MAX_RESTARTS, RESTART_WAIT_MS, supervise } from '../src/supervise.js';
import type { SuperviseDeps } from '../src/supervise.js';

function harness(codes: (number | null)[], o: { stop?: () => boolean; open?: () => boolean; interruptAfter?: number } = {}) {
  const logs: { event: string; detail: Record<string, unknown> }[] = [];
  const sleeps: number[] = [];
  let runs = 0;
  let interrupted = false;
  const deps: SuperviseDeps = {
    runChild: async () => {
      runs++;
      if (o.interruptAfter === runs) interrupted = true;
      return codes.length === 0 ? 0 : (codes.shift() ?? null);
    },
    stopFileExists: o.stop ?? (() => false),
    windowOpen: o.open ?? (() => true),
    log: (event, detail) => logs.push({ event, detail: detail as Record<string, unknown> }),
    sleep: async (ms) => void sleeps.push(ms),
    interrupted: () => interrupted,
  };
  return { deps, logs, sleeps, runs: () => runs };
}

describe('supervisor', () => {
  it('a normal finish (exit 0) is not restarted', async () => {
    const h = harness([0]);
    expect(await supervise(h.deps)).toBe(0);
    expect(h.runs()).toBe(1);
    expect(h.logs).toEqual([]);
  });

  it('exit 3 and a crash are restarted after 2 minutes, logging supervisor_restart; infra waits 10 minutes', async () => {
    const h = harness([3, null, 4, 0]);
    expect(await supervise(h.deps)).toBe(0);
    expect(h.runs()).toBe(4);
    expect(h.sleeps).toEqual([RESTART_WAIT_MS, RESTART_WAIT_MS, INFRA_RESTART_WAIT_MS]);
    expect(h.logs.map((l) => l.detail)).toEqual([
      { exitCode: 3, restart: 1, waitMs: RESTART_WAIT_MS },
      { exitCode: null, restart: 2, waitMs: RESTART_WAIT_MS },
      { exitCode: 4, restart: 3, waitMs: INFRA_RESTART_WAIT_MS },
    ]);
    expect(h.logs.every((l) => l.event === 'supervisor_restart')).toBe(true);
  });

  it('gives up after 6 restarts', async () => {
    const h = harness(Array.from({ length: 10 }, () => 3));
    expect(await supervise(h.deps)).toBe(3);
    expect(h.runs()).toBe(MAX_RESTARTS + 1);
    expect(h.logs.filter((l) => l.event === 'supervisor_restart')).toHaveLength(MAX_RESTARTS);
    expect(h.logs.at(-1)).toMatchObject({ event: 'supervisor_giving_up' });
  });

  it('no restart with a STOP file, a closed window, or a fatal exit 1', async () => {
    for (const [codes, o] of [[[3], { stop: () => true }], [[3], { open: () => false }], [[1], {}]] as const) {
      const h = harness([...codes], o);
      await supervise(h.deps);
      expect(h.runs()).toBe(1);
      expect(h.logs.map((l) => l.event)).toEqual(['supervisor_giving_up']);
    }
  });

  it('a STOP file created during the wait cancels the relaunch', async () => {
    let stop = false;
    const h = harness([3, 0], { stop: () => stop });
    h.deps.sleep = async () => void (stop = true);
    expect(await supervise(h.deps)).toBe(3);
    expect(h.runs()).toBe(1);
  });

  it('Ctrl+C stops everything without a restart', async () => {
    const h = harness([3, 3], { interruptAfter: 1 });
    expect(await supervise(h.deps)).toBe(130);
    expect(h.runs()).toBe(1);
    expect(h.logs).toEqual([]);
  });
});

describe('exit codes and disk', () => {
  it('maps night statuses to exit codes', () => {
    expect(exitCodeForStatus('succeeded')).toBe(0);
    expect(exitCodeForStatus('stopped')).toBe(0);
    expect(exitCodeForStatus('infra_error')).toBe(4);
    expect(exitCodeForStatus('failed')).toBe(3);
  });

  it('cleanTarget deletes <worktree>/target and ignores a missing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nj-disk-'));
    const target = join(dir, 'org__joda__time__A', 'target', 'classes');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'x.class'), 'x');
    expect(cleanTarget(dir, 'src/main/java/org/joda/time/A.java')).toBe(true);
    expect(existsSync(join(dir, 'org__joda__time__A', 'target'))).toBe(false);
    expect(existsSync(join(dir, 'org__joda__time__A'))).toBe(true);
    expect(cleanTarget(dir, 'src/main/java/Nope.java')).toBe(true);
  });

  it('freeDiskGb reads a number for a real path', () => {
    expect(freeDiskGb(tmpdir())).toBeGreaterThan(0);
  });
});
