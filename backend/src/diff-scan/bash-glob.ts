import { type BracketGlobPart } from 'unbash';

export type GlobToken = 'star' | ((char: string) => boolean);

export const anyChar: GlobToken = () => true;

export function literalTokens(text: string): GlobToken[] {
  return [...text].map((expected) => (char: string) => char === expected);
}

/**
 * Null for character classes and expansions inside the brackets.
 */
export function bracketToken(part: BracketGlobPart): GlobToken | null {
  const body = part.text.slice(1, -1);
  if (/\[:|[$`\\]/.test(body)) return null;

  const isNegated = /^[!^]/.test(body);
  const members = isNegated ? body.slice(1) : body;
  const ranges = [...members.matchAll(/(.)-(.)|(.)/gs)].map(([, from, to, single]) => [from ?? single, to ?? single]);
  return (char) => ranges.some(([from, to]) => char >= from && char <= to) !== isNegated;
}

/**
 * All positions where a match that begins at `start` can end. Tracks positions instead of a
 * regular expression, because PKGBUILD authors choose the pattern and could force backtracking.
 */
function matchEnds(text: string, tokens: readonly GlobToken[], start: number): ReadonlySet<number> {
  let positions = new Set([start]);
  for (const token of tokens) {
    const next = new Set<number>();
    if (token === 'star') {
      for (let position = Math.min(...positions); position <= text.length; position++) next.add(position);
    } else {
      for (const position of positions) {
        if (position < text.length && token(text[position])) {
          next.add(position + 1);
        }
      }
    }

    if (next.size === 0) return next;

    positions = next;
  }

  return positions;
}

function longestMatch(text: string, tokens: readonly GlobToken[], start: number): number | null {
  const ends = matchEnds(text, tokens, start);
  return ends.size === 0 ? null : Math.max(...ends);
}

function reversed(text: string): string {
  return text.split('').reverse().join('');
}

export function stripPrefix(text: string, tokens: readonly GlobToken[], longest: boolean): string {
  const ends = matchEnds(text, tokens, 0);
  if (ends.size === 0) return text;

  return text.slice(longest ? Math.max(...ends) : Math.min(...ends));
}

export function stripSuffix(text: string, tokens: readonly GlobToken[], longest: boolean): string {
  return reversed(stripPrefix(reversed(text), tokens.toReversed(), longest));
}

export function replaceMatches(
  text: string,
  tokens: readonly GlobToken[],
  replacement: string,
  operator: '/' | '//' | '/#' | '/%',
): string {
  if (operator === '/#') {
    const end = longestMatch(text, tokens, 0);
    return end === null ? text : replacement + text.slice(end);
  }
  if (operator === '/%') {
    const length = longestMatch(reversed(text), tokens.toReversed(), 0);
    return length === null ? text : text.slice(0, text.length - length) + replacement;
  }

  let result = '';
  let position = 0;
  while (position < text.length) {
    const end = longestMatch(text, tokens, position);
    if (end === null || end === position) {
      result += text[position];
      position++;
      continue;
    }

    result += replacement;
    position = end;
    if (operator === '/') break;
  }

  return result + text.slice(position);
}
