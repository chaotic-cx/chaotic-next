import { type Fragment, known } from './bash-expansion';
import { type ArrayElement, parseAssignedValue, PkgbuildEvaluator, SOURCE_ARRAY } from './pkgbuild-evaluator';
import { isCommentLine } from './rules/diff-utils';
import { scanBrackets, stripInlineComment } from './rules/shell-text';

const REPUTABLE_HOSTS = [
  'apache.org',
  'archlinux.org',
  'bitbucket.org',
  'codeberg.org',
  'cpan.org',
  'crates.io',
  'debian.org',
  'freedesktop.org',
  'gitlab.com',
  'github.com',
  'githubusercontent.com',
  'gnu.org',
  'gnome.org',
  'googlesource.com',
  'hackage.haskell.org',
  'kernel.org',
  'metacpan.org',
  'mozilla.org',
  'pypi.org',
  'files.pythonhosted.org',
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'rubygems.org',
  'sourceforge.net',
];

const VCS_SOURCE = /(?:^|\s|::)(?:git|svn|hg|bzr)\+[A-Za-z]/;
const UNRESOLVED_HOST = /[$`]/;
const GIT_URL = /\.git(?:[?#].*)?$/i;

/** Matches a `.SRCINFO` scalar assignment such as `url = https://example.org`. */
const SRCINFO_KEY_VALUE = /^\s*([A-Za-z0-9_]+)\s*=\s*(.+)$/;

/** The `: ${NAME:=default}` idiom packages use for user-overridable build options. */
export const DEFAULT_VALUE_ASSIGNMENT = /^\s*:\s*"?\$\{([A-Za-z_][A-Za-z0-9_]*):?=([^}]*)\}"?/;
export const SHELL_BLOCK_START = /^\s*(?:if|for|while|until|case)\b/;
export const SHELL_BLOCK_END = /^\s*(?:fi|done|esac)\b/;

/**
 * makepkg splits a source entry at the first `::` that is directly followed by
 * a URI scheme, so `filename::https://…` renames the download while the `::`
 * inside bash substring expansions like `${commit::7}` stays untouched.
 */
const FILENAME_URL_SEPARATOR = /^(.*?)::(?=[A-Za-z][A-Za-z0-9+.-]*:\/\/)/;

export function isVcsSource(raw: string): boolean {
  return VCS_SOURCE.test(raw) || GIT_URL.test(raw);
}

export interface SourceEntry {
  raw: string;
  /** The download URL, split off a makepkg `filename::url` prefix when present. */
  url: string;
  /** Optional rename target from the `filename::url` syntax. */
  fileName: string | null;
  host: string | null;
  isVcs: boolean;
  /** The part after `source`, for example `_x86_64`. The checksum arrays of the entry end with it too. */
  arraySuffix: string;
  /** False when a part of the entry needs execution or an unknown variable. `raw` keeps the shell source of that part. */
  isResolved: boolean;
  /** Line number of the source entry in the PKGBUILD, when it could be located. */
  line?: number;
}

export interface ParsedPkgbuild {
  text: string;
  entries: SourceEntry[];
  urlHost: string | null;
  vars: ReadonlyMap<string, string>;
  /** Resolved array values, for example of the checksum arrays. */
  arrays: ReadonlyMap<string, readonly string[]>;
  /** True when lines outside the visible text can change the source entries. */
  needsFullText: boolean;
}

function parseSourceEntry({ text, isKnown, arraySuffix }: SourceElement, line: number | undefined): SourceEntry {
  const separator = FILENAME_URL_SEPARATOR.exec(text);
  const fileName = separator?.[1] ?? null;
  const url = separator === null ? text : text.slice(separator[0].length);
  return {
    raw: text,
    url,
    fileName: fileName === '' ? null : fileName,
    host: hostOf(url),
    isVcs: isVcsSource(url),
    arraySuffix,
    isResolved: isKnown,
    line,
  };
}

export function hostOf(url: string): string | null {
  if (!/^[a-z+]+:\/\//i.test(url)) return null;

  try {
    const { host } = new URL(url.replace(/^[a-z]+\+/i, ''));
    return UNRESOLVED_HOST.test(host) ? null : host;
  } catch {
    return null;
  }
}

export function isReputable(host: string): boolean {
  return REPUTABLE_HOSTS.some((reputable) => host === reputable || host.endsWith(`.${reputable}`));
}

/**
 * Reserved top-level metadata that makepkg resolves from the package's own
 * declarations before expanding `source=`. When one stays unresolved after
 * scanning, the defining line merely fell outside the diff context window.
 * Makepkg still resolves it, so the download location is not unknown. The
 * scanner normally folds in the sibling `.SRCINFO` scalars to resolve these.
 * The membership set is the fallback for when no `.SRCINFO` is in the diff.
 */
const MAKEPKG_METADATA_VARS = new Set(['pkgname', 'pkgbase', 'pkgver', 'pkgrel', 'epoch', 'pkgdesc', 'arch', 'url']);
const VARIABLE_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)[^}]*\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/** True when the download location stays unknown for a reason other than a clipped metadata line. */
export function isUnresolvable({ isResolved, raw }: SourceEntry): boolean {
  if (isResolved) return false;

  const remaining = raw.replace(VARIABLE_REFERENCE, (whole, bracedName: string | undefined, bareName: string) =>
    MAKEPKG_METADATA_VARS.has(bracedName ?? bareName) ? '' : whole,
  );
  return remaining === raw || UNRESOLVED_HOST.test(remaining);
}

export function extractScalarVars(pkgbuildText: string): Map<string, string> {
  const evaluator = new PkgbuildEvaluator(MAKEPKG_DEFAULTS);
  evaluator.run(pkgbuildText);

  return knownScalars(evaluator.variables);
}

/** Bash expands `${NAME}` of an array to its first element. */
function knownScalars(variables: ReadonlyMap<string, ArrayElement[]>): Map<string, string> {
  return new Map(
    [...variables].flatMap(([name, [first]]) => (first?.isKnown && first.text !== '' ? [[name, first.text]] : [])),
  );
}

/** Strips one matching surrounding quote pair, as PKGBUILD and .SRCINFO values use them. */
export function unquote(value: string): string {
  const quote = value[0];
  return (quote === '"' || quote === "'") && value.endsWith(quote) ? value.slice(1, -1) : value;
}

/** Makepkg-provided variables that are never declared in the PKGBUILD but have a stable default. */
const MAKEPKG_DEFAULTS: ReadonlyMap<string, Fragment> = new Map([['CARCH', known('x86_64')]]);
const ARRAY_REFERENCE = /\$\{[#!]?[A-Za-z_]\w*\[/;

/** Values can hold references of their own, because callers collect them without expansion. */
function asFragments(vars: ReadonlyMap<string, string>): Map<string, Fragment> {
  return new Map([...vars].map(([name, text]) => [name, { text, isKnown: !UNRESOLVED_HOST.test(text) }]));
}

/**
 * Expands the parameter references of an unquoted value. Null when a part cannot be known:
 * unknown variables, command substitutions, and array references, which `vars` cannot answer.
 */
export function substituteVars(template: string, vars: ReadonlyMap<string, string>): string | null {
  if (ARRAY_REFERENCE.test(template)) return null;

  const value = parseAssignedValue(`"${template.replace(/\\?"/g, '\\"')}"`);
  if (value?.type !== 'Word') return null;

  const evaluator = new PkgbuildEvaluator(new Map([...MAKEPKG_DEFAULTS, ...asFragments(vars)]));
  const { text, isKnown } = evaluator.expandValue(value);
  return isKnown ? text : null;
}

/**
 * Extracts the scalar assignments of a `.SRCINFO` file (e.g. `url = https://…`)
 * from its visible lines. The first value for a key wins, mirroring how
 * makepkg reads the top-level block before the per-package tables.
 */
export function parseSrcinfoVariables(lines: Iterable<string>): ReadonlyMap<string, string> {
  const variables = new Map<string, string>();
  for (const text of lines) {
    if (isCommentLine(text)) continue;

    const match = text.match(SRCINFO_KEY_VALUE);
    if (!match) continue;

    const name = match[1];
    if (!variables.has(name)) {
      variables.set(name, unquote(match[2].trim()));
    }
  }

  return variables;
}

type VisibleLine = { line: number; text: string };

const SOURCE_ASSIGNMENT = new RegExp(`^[ \\t]*${SOURCE_ARRAY.source.slice(1, -1)}\\+?=`, 'm');

interface SourceElement extends ArrayElement {
  arraySuffix: string;
}

function sourceElements(variables: ReadonlyMap<string, ArrayElement[]>): SourceElement[] {
  return [...variables]
    .filter(([name]) => SOURCE_ARRAY.test(name))
    .flatMap(([name, elements]) =>
      elements.map((element) => ({ ...element, arraySuffix: name.slice('source'.length) })),
    );
}

/** Each source array has its own checksum arrays. */
export function entriesByArray(entries: readonly SourceEntry[]): ReadonlyMap<string, SourceEntry[]> {
  return Map.groupBy(entries, (entry) => entry.arraySuffix);
}

/** True when a `source=(` does not close before the hunk ends, so some entries are not visible. */
function isSourceClipped(lines: readonly VisibleLine[]): boolean {
  return lines.some(({ text }, start) => {
    if (!SOURCE_ASSIGNMENT.test(text)) return false;

    let depth = 0;
    let quote: string | null = null;
    for (let index = start; index < lines.length; index++) {
      if (lines[index].line !== lines[start].line + index - start) return true;

      const line = quote === null ? stripInlineComment(lines[index].text) : lines[index].text;
      const scan = scanBrackets(line, '(', quote);
      depth += scan.balance;
      quote = scan.quote;
      if (depth <= 0 && quote === null) return false;
    }

    return true;
  });
}

/**
 * Unbalanced quotes or brackets before a clipped `source=` can hide it from the parser,
 * so the parse starts again at the assignment itself.
 */
function recoverSources(text: string, inherited: ReadonlyMap<string, Fragment>): SourceElement[] {
  const start = text.search(SOURCE_ASSIGNMENT);
  if (start === -1) return [];

  const evaluator = new PkgbuildEvaluator(inherited);
  evaluator.run(text.slice(start));

  return sourceElements(evaluator.variables).map((element) => ({ ...element, offset: element.offset + start }));
}

/**
 * Resolves the source entries, so host detection works for "$url/..." sources and findings show the
 * actual URL. Diffs hold only changed hunks. `fullText` supplies the rest of the file, and without it
 * the sibling `.SRCINFO` scalars fill the gaps. Only entries on visible lines are returned.
 */
export function parsePkgbuild(
  lines: readonly VisibleLine[],
  srcinfoVariables: ReadonlyMap<string, string>,
  fullText?: string,
): ParsedPkgbuild {
  const text = lines.map((line) => line.text).join('\n');
  const evaluatedText = fullText ?? text;
  const inherited = new Map([...MAKEPKG_DEFAULTS, ...asFragments(srcinfoVariables)]);
  const evaluator = new PkgbuildEvaluator(inherited);
  evaluator.run(evaluatedText);

  const vars = knownScalars(evaluator.variables);
  let sources = sourceElements(evaluator.variables);
  if (evaluator.isIncomplete) {
    const recovered = recoverSources(evaluatedText, new Map([...inherited, ...asFragments(vars)]));
    sources = recovered.length > sources.length ? recovered : sources;
  }

  const visibleLines = new Set(lines.map(({ line }) => line));
  const entries = sources
    .filter((element) => element.text !== '')
    .map((element) => {
      const index = evaluatedText.slice(0, element.offset).split('\n').length - 1;
      return parseSourceEntry(element, fullText === undefined ? lines[index]?.line : index + 1);
    })
    .filter(({ line }) => line !== undefined && visibleLines.has(line));
  return {
    text,
    entries,
    urlHost: hostOf(evaluator.variables.get('url')?.[0]?.text ?? ''),
    vars,
    arrays: new Map(
      [...evaluator.variables].map(([name, elements]) => [name, elements.map((element) => element.text)]),
    ),
    needsFullText: fullText === undefined && (entries.some(isUnresolvable) || isSourceClipped(lines)),
  };
}
