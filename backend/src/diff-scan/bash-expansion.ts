import { type BraceExpansionPart } from 'unbash';

/**
 * Text of an expansion. When `isKnown` is false, the parts that need execution or an unset variable
 * keep their shell source, as in `https://example.org/$(uname -m)`.
 */
export interface Fragment {
  text: string;
  isKnown: boolean;
}

/**
 * Doubling (`a=$a$a`) grows without bound.
 */
const MAX_TEXT_LENGTH = 8192;
const NUMERIC_RANGE = /^(-?\d+)\.\.(-?\d+)$/;

export const known = (text: string): Fragment => ({ text, isKnown: true });
export const unknown = (text: string): Fragment => ({ text, isKnown: false });

export function concat(left: Fragment, right: Fragment): Fragment {
  const text = left.text + right.text;
  return text.length > MAX_TEXT_LENGTH
    ? unknown(text.slice(0, MAX_TEXT_LENGTH))
    : { text, isKnown: left.isKnown && right.isKnown };
}

/**
 * Collects the words that one shell word expands to.
 */
export class FieldBuilder {
  private readonly fields: Fragment[] = [];
  private current: Fragment | null = null;

  constructor(private readonly splitsWords: boolean) {}

  append(fragment: Fragment): void {
    this.current = this.current === null ? fragment : concat(this.current, fragment);
  }

  appendUnquoted(fragment: Fragment): void {
    if (!this.splitsWords || !fragment.isKnown) {
      this.append(fragment);
      return;
    }

    for (const piece of fragment.text.split(/(\s+)/)) {
      if (/^\s+$/.test(piece)) this.endField();
      else if (piece !== '') this.append(known(piece));
    }
  }

  /**
   * Separates two list values: a new word in an array, a space in an assignment.
   */
  appendSeparator(): void {
    if (this.splitsWords) this.endField();
    else this.append(known(' '));
  }

  private endField(): void {
    if (this.current === null) return;

    this.fields.push(this.current);
    this.current = null;
  }

  finish(): Fragment[] {
    this.endField();
    return this.fields;
  }
}

/**
 * Splits `{a,b{c,d}}` at its own commas. Null when bash keeps the braces.
 */
export function braceAlternatives(part: BraceExpansionPart): string[] | null {
  const body = part.text.slice(1, -1);
  const range = body.match(NUMERIC_RANGE);
  if (range !== null) return numericRange(range[1], range[2]);

  const alternatives = [''];
  let depth = 0;
  for (const char of body) {
    if (char === '{') depth++;
    else if (char === '}') depth--;

    if (char === ',' && depth === 0) alternatives.push('');
    else alternatives[alternatives.length - 1] += char;
  }

  return alternatives.length > 1 ? alternatives : null;
}

const MAX_RANGE_LENGTH = 1000;

function numericRange(fromText: string, toText: string): string[] | null {
  const from = Number.parseInt(fromText, 10);
  const to = Number.parseInt(toText, 10);
  const length = Math.abs(to - from) + 1;
  if (length > MAX_RANGE_LENGTH) return null;

  const isPadded = [fromText, toText].some((text) => /^-?0\d/.test(text));
  const width = isPadded ? Math.max(fromText.length, toText.length) : 0;
  const direction = to >= from ? 1 : -1;
  return Array.from({ length }, (unused, index) => String(from + index * direction).padStart(width, '0'));
}

export function sliceBounds(length: number, offset: number, count: number | undefined): [number, number] | null {
  const start = offset < 0 ? length + offset : Math.min(offset, length);
  if (start < 0) return [0, 0];
  if (count === undefined) return [start, length];

  const end = count < 0 ? length + count : Math.min(start + count, length);
  return end < start ? null : [start, end];
}

export function transformCase(text: string, operator: '^' | '^^' | ',' | ',,'): string {
  switch (operator) {
    case '^^':
      return text.toUpperCase();
    case ',,':
      return text.toLowerCase();
    case '^':
      return text.slice(0, 1).toUpperCase() + text.slice(1);
    case ',':
      return text.slice(0, 1).toLowerCase() + text.slice(1);
  }
}

const TRANSFORM_CASES = new Map<string, Parameters<typeof transformCase>[1]>([
  ['L', ',,'],
  ['U', '^^'],
  ['u', '^'],
]);

/**
 * Applies `${name@U}` and its siblings. Null for operators that quote or decode.
 */
export function transformText(text: string, operator: string): string | null {
  const caseOperator = TRANSFORM_CASES.get(operator);
  return caseOperator ? transformCase(text, caseOperator) : null;
}

export function lengthOf(selected: Fragment[], isList: boolean): Fragment[] | undefined {
  if (isList) return [known(String(selected.length))];

  const [value] = selected;
  return value.isKnown ? [known(String(value.text.length))] : undefined;
}
