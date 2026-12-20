import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { countSurefireTests } from '../src/lib/surefire.js';
import { nextClockAfter } from '../src/lib/window.js';

describe('nextClockAfter', () => {
  it('an evening start closes the next morning', () => {
    expect(nextClockAfter(new Date(2026, 2, 4, 22, 0), '06:30')).toEqual(new Date(2026, 2, 5, 6, 30));
  });
  it('an early-morning start closes the same morning', () => {
    expect(nextClockAfter(new Date(2026, 2, 5, 5, 0), '06:30')).toEqual(new Date(2026, 2, 5, 6, 30));
  });
  it('exactly at the time means the next day', () => {
    expect(nextClockAfter(new Date(2026, 2, 5, 6, 30), '06:30')).toEqual(new Date(2026, 2, 6, 6, 30));
  });
});

describe('countSurefireTests', () => {
  function reports(files: Record<string, number>, ageSec: Record<string, number> = {}): string {
    const wt = mkdtempSync(join(tmpdir(), 'nj-sf-'));
    const dir = join(wt, 'target', 'surefire-reports');
    mkdirSync(dir, { recursive: true });
    for (const [name, tests] of Object.entries(files)) {
      const path = join(dir, `TEST-${name}.xml`);
      writeFileSync(path, `<?xml version="1.0"?>\n<testsuite xmlns:xsi="x" name="${name}" time="0.1" tests="${tests}" errors="0" skipped="0" failures="0">\n</testsuite>`);
      const when = new Date(Date.now() - (ageSec[name] ?? 0) * 1000);
      utimesSync(path, when, when);
    }
    return wt;
  }

  it('sums the tests attribute of every fresh report', () => {
    expect(countSurefireTests(reports({ A: 3, B: 4 }), 0)).toBe(7);
  });
  it('ignores reports older than sinceMs (a deleted test class cannot hide a drop)', () => {
    const wt = reports({ A: 3, B: 4 }, { B: 3600 });
    expect(countSurefireTests(wt, Date.now() - 60_000)).toBe(3);
  });
  it('is undefined when there are no reports', () => {
    expect(countSurefireTests(mkdtempSync(join(tmpdir(), 'nj-sf-')), 0)).toBeUndefined();
    expect(countSurefireTests(reports({ A: 3 }, { A: 3600 }), Date.now() - 60_000)).toBeUndefined();
  });
});
