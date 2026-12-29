import { PkgbuildEvaluator } from './pkgbuild-evaluator';
import { describe, expect, it } from 'vitest';

const MAX_DURATION_MS = 2000;
const UNKNOWN = 'unknown: ';

function evaluate(script: string): string[] | undefined {
  const evaluator = new PkgbuildEvaluator();
  evaluator.run(script);

  return evaluator.variables.get('x')?.map(({ text, isKnown }) => (isKnown ? text : UNKNOWN + text));
}

const EXPANSIONS: Record<string, string> = {
  '${v%.*}': '1.2',
  '${v%%.*}': '1',
  '${v#*.}': '2.3',
  '${v##*.}': '3',
  '${v//./_}': '1_2_3',
  '${v/./_}': '1_2.3',
  '${v//[0-9]/n}': 'n.n.n',
  '${v//[!0-9]/}': '123',
  '${v/.*/}': '1',
  '${v/#1/v}': 'v.2.3',
  '${v/%3/x}': '1.2.x',
  '${v::3}': '1.2',
  '${v: -1}': '3',
  '${v:0:-2}': '1.2',
  '${v:0:${#w}}': '1.2',
  '${w^}': 'AbC',
  '${w^^}': 'ABC',
  '${w,,}': 'abc',
  '${w@U}': 'ABC',
  '${unset:-$v}': '1.2.3',
  '${empty:-d}': 'd',
  '${empty-d}': '',
  '${v:+has}': 'has',
  '${unset:+has}': '',
  '${!ref}': 'abC',
  "'$v'": '$v',
  '"a\\$b"': 'a$b',
  '$(uname -m)': `${UNKNOWN}$(uname -m)`,
  '`date`': `${UNKNOWN}\`date\``,
  '$unset': `${UNKNOWN}$unset`,
  '${v//[[:digit:]]/}': `${UNKNOWN}\${v//[[:digit:]]/}`,
  'a-$(id)-$v': `${UNKNOWN}a-$(id)-1.2.3`,
};

const LISTS: Record<string, string[]> = {
  'x=(a{b,c{d,e}})': ['ab', 'acd', 'ace'],
  'x=(p{08..10})': ['p08', 'p09', 'p10'],
  'l=(a b); x=("${l[@]/#/p-}")': ['p-a', 'p-b'],
  'l=(a b); x=(${l[1]})': ['b'],
  'l="a b"; x=($l "$l")': ['a', 'b', 'a b'],
  'for i in 1 2; do x+=("p$i"); done': ['p1', 'p2'],
  'if true; then x=(a); else x=(b); fi': ['a', 'b'],
  'set_x() { x=(a); }; set_x': ['a'],
};

const EXPENSIVE_SCRIPTS: Record<string, string> = {
  'text that doubles': `x=aaaaaaaa\n${'x=$x$x\n'.repeat(60)}`,
  'a list that doubles': `x=(a b)\n${'x=("${x[@]}" "${x[@]}")\n'.repeat(60)}`,
  'nested loops': `${'for i in {1..999}; do\n'.repeat(6)}x=a\n${'done\n'.repeat(6)}`,
  'recursion': 'x() { x; x; }\nx',
  'backtracking patterns': `v=${'a'.repeat(4000)}\nx=\${v//${'*a'.repeat(200)}b/}`,
};

describe('PkgbuildEvaluator', () => {
  it('expands parameters like bash and marks what needs execution', () => {
    const actual = Object.keys(EXPANSIONS).map((expression) => [
      expression,
      evaluate(`v=1.2.3\nw=abC\nempty=\nref=w\nx=${expression}`)?.[0],
    ]);

    expect(Object.fromEntries(actual)).toEqual(EXPANSIONS);
  });

  it('expands arrays, braces, loops and branches', () => {
    const actual = Object.keys(LISTS).map((script) => [script, evaluate(script)]);

    expect(Object.fromEntries(actual)).toEqual(LISTS);
  });

  it('applies reassignments in order', () => {
    expect(evaluate('pkgname=python-a-b\nx=${pkgname#python-}\nx=${x//-/_}')).toEqual(['a_b']);
  });

  it('distrusts values that a command reads from outside', () => {
    expect(evaluate('x=good\nread -r x < file')).toEqual([`${UNKNOWN}$x`]);
  });

  it('ignores functions without a call', () => {
    expect(evaluate('build() {\n  x=(a)\n}')).toBeUndefined();
  });

  it.each(Object.keys(EXPENSIVE_SCRIPTS))('bounds the work for %s', (name) => {
    const started = performance.now();
    evaluate(EXPENSIVE_SCRIPTS[name]);

    expect(performance.now() - started).toBeLessThan(MAX_DURATION_MS);
  });
});
