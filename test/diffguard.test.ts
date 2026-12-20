import { describe, expect, it } from 'vitest';
import { checkDiff, parseDiffU0 } from '../src/agents/diffguard.js';
import type { ChangedLine } from '../src/agents/diffguard.js';

const T = 'src/main/java/A.java';
const rm = (oldLine: number, text = 'x();'): ChangedLine => ({ kind: 'removed', oldLine, text });
const add = (oldLine: number, text = 'y();'): ChangedLine => ({ kind: 'added', oldLine, text });

function guard(lines: ChangedLine[], rule = 'java:S1125', issueLine = 100, files: string[] = [T]) {
  return checkDiff({ files, lines, target: T, issueLine, rule });
}

function range(from: number, to: number, make: (n: number) => ChangedLine): ChangedLine[] {
  const out: ChangedLine[] = [];
  for (let n = from; n <= to; n++) out.push(make(n));
  return out;
}

describe('diff guard: basics', () => {
  it('empty when nothing changed', () => {
    expect(guard([], 'java:S1125', 100, []).verdict).toBe('empty');
  });
  it('rejects a change to another file', () => {
    const v = guard([rm(100)], 'java:S1125', 100, [T, 'src/main/java/B.java']);
    expect(v).toMatchObject({ verdict: 'reject' });
  });
  it('rejects a new stray file', () => {
    expect(guard([rm(100)], 'java:S1125', 100, [T, 'notes.txt']).verdict).toBe('reject');
  });
  it('accepts a small change at the issue line', () => {
    expect(guard([rm(100), add(100)])).toEqual({ verdict: 'ok', counted: 2 });
  });
  it('allows exactly 10 changed lines, rejects 11', () => {
    expect(guard(range(1, 10, () => add(100))).verdict).toBe('ok');
    expect(guard(range(1, 11, () => add(100)))).toMatchObject({ verdict: 'reject' });
  });
  it('allows +/-6, rejects 7 away', () => {
    expect(guard([rm(94)]).verdict).toBe('ok');
    expect(guard([rm(106)]).verdict).toBe('ok');
    expect(guard([rm(93)]).verdict).toBe('reject');
    expect(guard([rm(107)]).verdict).toBe('reject');
  });
  it('rejects a file change with no line changes', () => {
    expect(guard([]).verdict).toBe('reject');
  });
});

describe('diff guard: S1066 distant closing brace', () => {
  const merge = [rm(100, '    if (a) {'), rm(101, '      if (b) {'), add(100, '    if (a && b) {')];
  it('allows a removed closing brace far below the block', () => {
    const v = guard([...merge, rm(125, '    }')], 'java:S1066');
    expect(v).toEqual({ verdict: 'ok', counted: 3 });
  });
  it('does not count removed braces toward the 10-line limit', () => {
    const braces = range(120, 135, (n) => rm(n, '  }  '));
    expect(guard([...merge, ...braces], 'java:S1066').verdict).toBe('ok');
  });
  it('rejects a distant brace for any other rule', () => {
    expect(guard([...merge, rm(125, '    }')], 'java:S1125').verdict).toBe('reject');
  });
  it('rejects a distant removed line that is not just a brace', () => {
    expect(guard([...merge, rm(125, '    } else {')], 'java:S1066').verdict).toBe('reject');
  });
  it('rejects a distant ADDED brace', () => {
    expect(guard([...merge, add(125, '}')], 'java:S1066').verdict).toBe('reject');
  });
});

describe('diff guard: S125 multi-line comment deletion', () => {
  const comment = (n: number): ChangedLine => rm(n, `// old code ${n}`);
  it('allows up to 30 contiguous comment lines starting at the issue line', () => {
    const v = guard(range(100, 129, comment), 'java:S125');
    expect(v).toEqual({ verdict: 'ok', counted: 0 });
  });
  it('rejects a comment run of 31 lines', () => {
    expect(guard(range(100, 130, comment), 'java:S125').verdict).toBe('reject');
  });
  it('allows a run that extends above the issue line', () => {
    expect(guard(range(80, 100, comment), 'java:S125').verdict).toBe('ok');
  });
  it('rejects a distant comment separated by a gap', () => {
    const lines = [...range(100, 105, comment), ...range(120, 125, comment)];
    expect(guard(lines, 'java:S125').verdict).toBe('reject');
  });
  it('handles block-comment lines', () => {
    const block = [rm(100, '/*'), ...range(101, 120, (n) => rm(n, ' * code')), rm(121, ' */')];
    expect(guard(block, 'java:S125').verdict).toBe('ok');
  });
  it('rejects the same distant comments for another rule', () => {
    expect(guard(range(100, 125, comment), 'java:S1125').verdict).toBe('reject');
  });
  it('rejects a distant removed code line even for S125', () => {
    expect(guard([...range(100, 103, comment), rm(130, 'int x = 1;')], 'java:S125').verdict).toBe('reject');
  });
});

describe('parseDiffU0', () => {
  const diff = [
    'diff --git a/A.java b/A.java',
    'index 111..222 100644',
    '--- a/A.java',
    '+++ b/A.java',
    '@@ -10,2 +10 @@ class A {',
    '-    foo();',
    '---not a header, a removed line starting with --',
    '+    bar();',
    '@@ -40,0 +40,1 @@',
    '+    inserted();',
    '',
  ].join('\n');
  it('numbers removed and added lines in original coordinates', () => {
    const lines = parseDiffU0(diff);
    expect(lines).toEqual([
      { kind: 'removed', oldLine: 10, text: '    foo();' },
      { kind: 'removed', oldLine: 11, text: '--not a header, a removed line starting with --' },
      { kind: 'added', oldLine: 10, text: '    bar();' },
      { kind: 'added', oldLine: 40, text: '    inserted();' },
    ]);
  });
});

describe('diff guard: test files', () => {
  const TT = 'src/test/java/A.java';
  const tguard = (lines: ChangedLine[], rule = 'java:S1130') =>
    checkDiff({ files: [TT], lines, target: TT, issueLine: 100, rule, testFile: true });

  it('accepts a plain change', () => {
    expect(tguard([rm(100, 'import java.io.IOException;')])).toEqual({ verdict: 'ok', counted: 1 });
  });

  it.each(['assert', 'fail(', '@Test', '@Before', '@After', 'expect', 'verify(', 'Assert.'])(
    'rejects an added or removed line containing %s, with the reason',
    (token) => {
      for (const make of [rm, add]) {
        const v = tguard([make(100, `    foo ${token} bar`)]);
        expect(v).toMatchObject({ verdict: 'reject' });
        expect((v as { reason: string }).reason).toContain('test file');
      }
    },
  );

  it('catches assertEquals and Assert.assertTrue spellings', () => {
    expect(tguard([rm(100, '    assertEquals(1, x);')]).verdict).toBe('reject');
    expect(tguard([add(100, '    Assert.assertTrue(ok);')]).verdict).toBe('reject');
    expect(tguard([rm(100, '    // assertEquals(1, x);')], 'java:S125').verdict).toBe('reject');
  });

  it('is not applied to main files', () => {
    expect(guard([rm(100, '    assertEquals(1, x);')]).verdict).toBe('ok');
  });
});

describe('diff guard: reserve rules (comment-only)', () => {
  const rg = (lines: ChangedLine[], rule = 'java:S1186', testFile = false) =>
    checkDiff({ files: [T], lines, target: T, issueLine: 100, rule, testFile });

  it('accepts only added comment lines', () => {
    expect(rg([add(101, '        // intentionally empty: nothing to release')]).verdict).toBe('ok');
    expect(rg([add(101, '        /* no-op by design */')], 'java:S108').verdict).toBe('ok');
  });
  it('rejects an added line of code, a removed line and a changed line', () => {
    expect(rg([add(101, '        return;')])).toMatchObject({ verdict: 'reject' });
    expect(rg([rm(100, 'void f() {}')])).toMatchObject({ verdict: 'reject' });
    expect(rg([rm(100, 'void f() {}'), add(100, 'void f() { // empty')])).toMatchObject({ verdict: 'reject' });
    expect(rg([add(101, '// ok'), add(102, '')])).toMatchObject({ verdict: 'reject' });
  });
  it('in test files a comment mentioning assert is fine, code is not', () => {
    expect(rg([add(101, '// no assert needed here')], 'java:S1186', true).verdict).toBe('ok');
    expect(rg([add(101, 'assertTrue(true);')], 'java:S1186', true).verdict).toBe('reject');
  });
  it('still enforces the +/-6 window', () => {
    expect(rg([add(120, '// far away')]).verdict).toBe('reject');
  });
});
