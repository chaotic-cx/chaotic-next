import { describe, expect, it } from 'vitest';
import { functionRegions, isQuotedAt } from './shell-text';

describe('isQuotedAt', () => {
  it.each([
    ['X', false],
    ['"X"', true],
    ["'X'", true],
    ['"a" X', false],
    ['"don\'t" X', false],
    ['\\" X', false],
    ['"\\" X"', true],
    ['"$(X)"', false],
    ['"$(echo "X")"', true],
    ['"`X`"', false],
    ['"$(true) X"', true],
    ["'$(X)'", true],
  ])('reads X in %j as quoted: %s', (text, expected) => {
    expect(isQuotedAt(text, text.indexOf('X'))).toBe(expected);
  });
});

describe('functionRegions', () => {
  it('returns top-level lines first, then one region per function', () => {
    const texts = ['a=1', 'f() {', '  if true; then { :; }', '  fi', '}', 'g() { :; }', 'b=2'];
    const lines = texts.map((text, index) => ({ line: index + 1, text }));

    const regions = functionRegions(lines).map((region) => region.map((line) => line.line));

    expect(regions).toEqual([[1, 7], [2, 3, 4, 5], [6]]);
  });
});
