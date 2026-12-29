import { type MergeRequestDiffSchema } from '@gitbeaker/core';
import { posix } from 'node:path';
import { type ParsedPkgbuild, parsePkgbuild, parseSrcinfoVariables } from '../pkgbuild';
import { isPathInScope, type RuleScope } from './diff-utils';
import { ScannedLine } from './scanned-line';
import { nextOpenFunction, type OpenFunction, scanBrackets, substitutionCloseIndex } from './shell-text';

const SRCINFO_FILE = '.SRCINFO';
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const CHECKSUM_ARRAY_START = /^\s*(?:md5|sha1|sha224|sha256|sha384|sha512|b2|ck)sums(?:_[A-Za-z0-9_]+)?\+?=\s*\(/;
/**
 * Hash literals and SKIP markers, quoted or bare. Anything else in a checksum array, such as a command substitution, stays visible.
 */
const CHECKSUM_VALUE = /(['"]?)(?:[0-9a-fA-F]{8,}|SKIP)\1/g;
const ECHO_HEREDOC_START = /^\s*cat\s*<<-?\s*(['"]?)([A-Za-z_]\w*)\1\s*$/;

export type ScannedChange = Pick<MergeRequestDiffSchema, 'diff' | 'new_path'> &
  Partial<Pick<MergeRequestDiffSchema, 'new_file' | 'deleted_file'>>;

/**
 * A changed file as the rules see it. Printed heredoc text is blanked everywhere.
 */
export class ScannedFile {
  readonly path: string;
  readonly isNew: boolean;
  readonly isDeleted: boolean;
  readonly diff: string;
  /**
   * Added and context lines of the new file.
   */
  readonly visibleLines: readonly ScannedLine[];
  /**
   * Removed line contents, for old-side comparisons.
   */
  readonly removedTexts: readonly string[];

  private readonly fullText?: string;
  private masked?: readonly ScannedLine[];
  private maskedWithHeader?: readonly ScannedLine[];
  private parsedPkgbuild?: ParsedPkgbuild | null;
  private buildStepLines?: ReadonlySet<number>;

  constructor(
    change: ScannedChange,
    private readonly srcinfoVariables: ReadonlyMap<string, string> = new Map(),
    fullText?: string,
  ) {
    this.path = change.new_path;
    this.isNew = change.new_file ?? false;
    this.isDeleted = change.deleted_file ?? false;
    this.diff = change.diff;
    const { visible, removed } = walkHunks(change.diff);
    this.fullText = fullText !== undefined && containsLines(fullText, visible) ? fullText : undefined;
    this.visibleLines = maskEchoHeredocs(visible);
    this.removedTexts = removed;
  }

  /**
   * Folds the literal scalars of each .SRCINFO into its sibling PKGBUILD, so untouched `url=` and `pkgver=` lines outside the diff hunks still resolve.
   * `fullTexts` holds the complete new version of a file by path, for diffs that clip the definition of a variable.
   */
  static fromChanges(
    changes: readonly ScannedChange[],
    fullTexts: ReadonlyMap<string, string> = new Map(),
  ): ScannedFile[] {
    const variablesByDirectory = new Map<string, ReadonlyMap<string, string>>();
    for (const change of changes) {
      if (change.deleted_file || posix.basename(change.new_path) !== SRCINFO_FILE) continue;

      const lines = new ScannedFile(change).visibleLines.map((line) => line.text);
      variablesByDirectory.set(posix.dirname(change.new_path), parseSrcinfoVariables(lines));
    }

    return changes.map(
      (change) =>
        new ScannedFile(
          change,
          variablesByDirectory.get(posix.dirname(change.new_path)),
          fullTexts.get(change.new_path),
        ),
    );
  }

  get directory(): string {
    return posix.dirname(this.path);
  }

  get name(): string {
    return posix.basename(this.path);
  }

  get addedLines(): readonly ScannedLine[] {
    return this.visibleLines.filter((line) => line.added);
  }

  /**
   * The visible lines as content rules read them. Checksum values and the leading comment block are data
   * that bash never executes, so they are blanked.
   */
  get maskedLines(): readonly ScannedLine[] {
    return (this.masked ??= maskHeaderComments(this.maskedLinesWithHeader));
  }

  get scannableLines(): readonly ScannedLine[] {
    return this.maskedLines.filter((line) => line.added);
  }

  /**
   * Keeps the leading comment block, for rules that inspect comments on purpose.
   */
  get scannableLinesWithHeader(): readonly ScannedLine[] {
    return this.maskedLinesWithHeader.filter((line) => line.added);
  }

  get pkgbuild(): ParsedPkgbuild | null {
    return (this.parsedPkgbuild ??= this.isInScope(['pkgbuild'])
      ? parsePkgbuild(this.visibleLines, this.srcinfoVariables, this.fullText)
      : null);
  }

  isInScope(scopes: readonly RuleScope[]): boolean {
    return isPathInScope(this.path, scopes);
  }

  /**
   * Lines inside PKGBUILD functions and in shipped helper files. A hunk that starts inside a function counts as global scope.
   */
  isBuildStepLine(line: number): boolean {
    if (this.isInScope(['install'])) return false;
    if (!this.isInScope(['pkgbuild'])) return true;

    return (this.buildStepLines ??= functionBodyLines(this.visibleLines)).has(line);
  }

  private get maskedLinesWithHeader(): readonly ScannedLine[] {
    return (this.maskedWithHeader ??= maskChecksumValues(this.visibleLines));
  }
}

/**
 * False when the text is another revision of the file than the diff.
 */
function containsLines(fullText: string, visible: readonly ScannedLine[]): boolean {
  const fullLines = fullText.split('\n');
  return visible.every(({ line, text }) => fullLines[line - 1] === text);
}

/**
 * Splits a unified diff into the lines of the new file and the removed lines. Lines before the first hunk header,
 * the "\ No newline at end of file" markers and the empty split artifact after the final newline are dropped.
 */
function walkHunks(diff: string): { visible: ScannedLine[]; removed: string[] } {
  const visible: ScannedLine[] = [];
  const removed: string[] = [];
  let inHunk = false;
  let newLineNumber = 0;
  for (const raw of diff.split('\n')) {
    const hunk = raw.match(HUNK_HEADER);
    if (hunk) {
      newLineNumber = Number.parseInt(hunk[1], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk || raw === '' || raw.startsWith('\\')) continue;

    if (raw.startsWith('-')) {
      removed.push(raw.slice(1));
      continue;
    }

    visible.push(new ScannedLine(newLineNumber, raw.slice(1), raw.startsWith('+')));
    newLineNumber++;
  }

  return { visible, removed };
}

/**
 * The definition line and the closing line can hold global code, so neither counts as body.
 * Stops at the first line that the diff does not show.
 */
function functionBodyLines(lines: readonly ScannedLine[]): ReadonlySet<number> {
  const body = new Set<number>();
  let open: OpenFunction | null = null;
  for (const [index, { line, text }] of lines.entries()) {
    if (line !== index + 1) break;

    const next = nextOpenFunction(open, text);
    if (open !== null && next !== null) {
      body.add(line);
    }

    open = next;
  }

  return body;
}

function maskChecksumValues(lines: readonly ScannedLine[]): ScannedLine[] {
  let depth = 0;
  let previousLine = 0;
  return lines.map((scanned) => {
    if (scanned.line !== previousLine + 1) {
      depth = 0;
    }

    previousLine = scanned.line;
    const opensArray = depth === 0 && CHECKSUM_ARRAY_START.test(scanned.text);
    if (!opensArray && depth <= 0) return scanned;

    const prefixEnd = opensArray ? scanned.text.indexOf('(') + 1 : 0;
    const body = scanned.text.slice(prefixEnd);
    depth = (opensArray ? 1 : depth) + scanBrackets(body, '(').balance;

    return scanned.withText(scanned.text.slice(0, prefixEnd) + body.replace(CHECKSUM_VALUE, "''"));
  });
}

/**
 * Blanks comment and empty lines from line 1 up to the first other line. Hunks that start later keep everything.
 */
function maskHeaderComments(lines: readonly ScannedLine[]): ScannedLine[] {
  const headerEnd = lines.findIndex(
    (line, index) => line.line !== index + 1 || !(line.isComment || line.text.trim() === ''),
  );
  return lines.map((line, index) => (headerEnd === -1 || index < headerEnd ? line.withText('') : line));
}

/**
 * Blanks the body of heredocs that only print text: `cat <<EOF` with no redirect and no pipe.
 * Rules match shell commands, and printed user instructions contain many path and command words.
 * Heredocs without a visible terminator keep every line.
 */
function maskEchoHeredocs(lines: readonly ScannedLine[]): ScannedLine[] {
  const masked = [...lines];
  for (let index = 0; index < lines.length; index++) {
    const opener = lines[index].text.match(ECHO_HEREDOC_START);
    if (!opener) continue;

    const end = heredocEnd(lines, index, opener[2]);
    if (end === null) continue;

    const body = lines.slice(index + 1, end);
    const isLiteral = opener[1] !== '';
    const executed = isLiteral ? body.map(() => '') : executedText(body.map((line) => line.text));
    masked.splice(index + 1, body.length, ...body.map((line, offset) => line.withText(executed[offset])));
    index = end;
  }

  return masked;
}

function heredocEnd(lines: readonly ScannedLine[], start: number, terminator: string): number | null {
  for (let index = start + 1; index < lines.length; index++) {
    if (lines[index].line !== lines[index - 1].line + 1) return null;
    if (lines[index].text.trim() === terminator) return index;
  }

  return null;
}

/**
 * Bash runs command substitutions in the body of an unquoted heredoc. Keeps those and blanks all other text.
 */
function executedText(texts: string[]): string[] {
  const body = texts.join('\n');
  let executed = '';
  for (let index = 0; index < body.length; index++) {
    const opensSubstitution = body[index] === '`' || body.startsWith('$(', index);
    const close = opensSubstitution ? substitutionCloseIndex(body, index) : null;
    if (close !== null) {
      executed += body.slice(index, close + 1);
      index = close;
    } else if (body[index] === '\\' && body[index + 1] !== '\n') {
      index++;
    } else if (body[index] === '\n') {
      executed += '\n';
    }
  }

  return executed.split('\n');
}
