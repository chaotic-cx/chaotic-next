/**
 * Matches `name() {`, `name() (` and brace-less `name()` definitions. Array opens like `source=(` stay excluded.
 * Split-package function names may contain dots, plus and minus signs.
 */
const FUNCTION_DEFINITION = /^[A-Za-z_][A-Za-z0-9_.+-]*\s*\((?:\)|\s*[{)])/;
const FUNCTION_BODY_END = /^[})]/;

const FUNCTION_HEADER = /^[^(]*\([^)]*\)?/;

export interface OpenFunction {
  bracket: OpeningBracket;
  /**
   * 0 until the body starts.
   */
  depth: number;
  quote: string | null;
}

/**
 * Removes a trailing `# comment` while respecting quoted values, so entries
 * like `libffi.so # libffi` stay intact and `pkgdesc='a # b'` is not truncated.
 */
export function stripInlineComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      }

      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#' && (index === 0 || /\s/.test(line[index - 1] ?? ''))) return line.slice(0, index).trimEnd();
  }

  return line;
}

type OpeningBracket = '(' | '{';

interface BracketScan {
  balance: number;
  quote: string | null;
}

/**
 * Net count of opening minus closing brackets outside quotes, and the quote still open at the end.
 */
export function scanBrackets(text: string, open: OpeningBracket, openQuote: string | null = null): BracketScan {
  const close = open === '(' ? ')' : '}';
  let balance = 0;
  let quote = openQuote;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '\\' && quote !== "'") {
      index++;
      continue;
    }
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      }

      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === open) balance++;
    else if (char === close) balance--;
  }

  return { balance, quote };
}

/**
 * The function that is still open after `rawLine`, or null in global scope.
 */
export function nextOpenFunction(current: OpenFunction | null, rawLine: string): OpenFunction | null {
  if (current !== null && FUNCTION_BODY_END.test(rawLine)) return null;

  const line = current?.quote ? rawLine : stripInlineComment(rawLine);
  if (current === null && !FUNCTION_DEFINITION.test(line)) return null;

  const isBodyPending = current === null || current.depth === 0;
  const body = current === null ? line.replace(FUNCTION_HEADER, '') : line;
  if (isBodyPending && body.trim() === '') return { bracket: '{', depth: 0, quote: null };

  const pendingBracket = body.trimStart().startsWith('(') ? '(' : '{';
  const bracket = isBodyPending ? pendingBracket : current.bracket;
  const { balance, quote } = scanBrackets(body, bracket, current?.quote);
  const depth = (current?.depth ?? 0) + balance;
  return depth > 0 ? { bracket, depth, quote } : null;
}

/**
 * Returns the index of the closing character when a substitution opens at `index`, otherwise null.
 */
export function substitutionCloseIndex(text: string, index: number): number | null {
  const char = text[index];
  const next = text[index + 1];

  if (char === '`') {
    const close = text.indexOf('`', index + 1);
    return close === -1 ? text.length : close;
  }

  const opensParenthesis = next === '(' && (char === '$' || char === '<' || char === '>');
  if (!opensParenthesis) return null;

  let depth = 0;
  for (let cursor = index + 1; cursor < text.length; cursor++) {
    if (text[cursor] === '(') depth++;
    else if (text[cursor] === ')') depth--;
    if (depth === 0) return cursor;
  }

  return text.length;
}

/**
 * True when bash reads the character at `index` as quoted text. Command substitutions inside
 * double quotes run, so their content is not quoted.
 */
export function isQuotedAt(text: string, index: number): boolean {
  let quote: string | null = null;
  for (let cursor = 0; cursor < index; cursor++) {
    const char = text[cursor];
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      }

      continue;
    }
    if (char === '\\') {
      cursor++;
      continue;
    }

    const close = substitutionCloseIndex(text, cursor);
    if (close !== null) {
      const start = cursor + (char === '`' ? 1 : 2);
      if (index <= close) return index > start && isQuotedAt(text.slice(start, close), index - start);

      cursor = close;
    } else if (char === quote) {
      quote = null;
    } else if (quote === null && (char === '"' || char === "'")) {
      quote = char;
    }
  }

  return quote !== null;
}

/**
 * Splits lines into one region per function, from the definition to the closing line, plus one region
 * for all top-level lines, which comes first.
 */
export function functionRegions<T extends { line: number; text: string }>(lines: readonly T[]): T[][] {
  const topLevel: T[] = [];
  const functions: T[][] = [];
  let open: OpenFunction | null = null;
  let previousLine = 0;
  for (const line of lines) {
    if (open !== null && line.line !== previousLine + 1) {
      // Hidden lines can hold brackets, so only an unindented closing bracket ends the function now.
      open = { ...open, depth: Number.POSITIVE_INFINITY, quote: null };
    }

    const wasOpen: boolean = open !== null;
    if (!wasOpen && FUNCTION_DEFINITION.test(line.text)) {
      functions.push([line]);
    } else {
      (wasOpen ? functions[functions.length - 1] : topLevel).push(line);
    }

    open = nextOpenFunction(open, line.text);
    previousLine = line.line;
  }

  return [topLevel, ...functions];
}
