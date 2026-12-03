import { type DiffScanSeverity } from '@chaotic-next/shared-lib';
import { type SourceEntry } from '../pkgbuild';
import { type RuleScope } from './diff-utils';
import { remoteDataLoader, type RuleDataLoader, type RuleLoadStatus } from './remote-data';
import { type ScannedFile } from './scanned-file';
import { type ScannedLine } from './scanned-line';
import { isQuotedAt } from './shell-text';

export interface RuleHit {
  line?: number;
  match: string;
  note?: string;
  severity?: DiffScanSeverity;
}

/** Hit of a cross-file check, which must name the file it points at. */
export type GroupRuleHit = RuleHit & { file: string };

/** Where a rule makes sense: MR changesets compare old vs new. Full-file scans see only content. */
export type RuleSurface = 'mr-diff' | 'full-file';

export interface RuleInfo {
  id: string;
  name: string;
  severity: DiffScanSeverity;
  description: string;
  /** When true findings from this rule are informational and do not count toward the malware score. */
  informational?: boolean;
  /** Limits the rule to certain scan surfaces. Defaults to running everywhere. */
  runsOn?: readonly RuleSurface[];
}

export interface Rule extends RuleInfo {
  /**
   * Severity for hits in build steps, see ScannedFile.isBuildStepLine. Install scriptlets and PKGBUILD global scope keep `severity`.
   */
  buildStepSeverity?: DiffScanSeverity;
  load?: () => Promise<RuleLoadStatus>;
  /**
   * Returns every hit in file order. The engine reports the worst one.
   */
  check(file: ScannedFile): RuleHit[];
}

/**
 * Cross-file checks receive every scanned file at once and run once per scan.
 */
export interface GroupRule extends RuleInfo {
  checkGroup(files: readonly ScannedFile[]): GroupRuleHit[];
}

export function lineHit(line: ScannedLine): RuleHit {
  return { line: line.line, match: line.text.trim() };
}

/**
 * The added lines that satisfy `matches`. Comment lines are skipped.
 */
export function matchingLines(
  file: ScannedFile,
  scopes: readonly RuleScope[],
  matches: (line: ScannedLine) => boolean,
): ScannedLine[] {
  if (!file.isInScope(scopes)) return [];

  return file.scannableLines.filter((line) => !line.isComment && matches(line));
}

export function lineHits(
  file: ScannedFile,
  scopes: readonly RuleScope[],
  matches: (line: ScannedLine) => boolean,
): RuleHit[] {
  return matchingLines(file, scopes, matches).map(lineHit);
}

export function entryHit(entry: SourceEntry): RuleHit {
  return { line: entry.line, match: entry.raw };
}

/**
 * Hits for the source entries of a PKGBUILD that satisfy `matches`.
 */
export function entryHits(
  file: ScannedFile,
  matches: (entry: SourceEntry) => boolean,
  note?: (entry: SourceEntry) => string,
): RuleHit[] {
  const entries = file.pkgbuild?.entries ?? [];
  return entries.filter(matches).map((entry) => ({ ...entryHit(entry), note: note?.(entry) }));
}

export interface RegexRuleOptions extends Omit<Rule, 'check' | 'load'> {
  pattern: RegExp;
  scopes?: RuleScope[];
  scanComments?: boolean;
  /** Skip matches inside quoted strings (for example, install scriptlet messages such as "sudo ..."). Only raw matches are affected. */
  skipQuoted?: boolean;
  /** Match the raw line only, for rules that detect the obfuscation itself. */
  rawOnly?: boolean;
}

export function regexRule(options: RegexRuleOptions): Rule {
  const { pattern, scopes = ['any'], scanComments, skipQuoted, rawOnly, ...info } = options;
  const matches = (line: ScannedLine): boolean => {
    if (skipQuoted) return matchesUnquoted(line.text, pattern);

    return rawOnly ? pattern.test(line.text) : line.matches(pattern);
  };

  return {
    ...info,
    check(file) {
      if (!scanComments) return lineHits(file, scopes, matches);
      if (!file.isInScope(scopes)) return [];

      return file.scannableLinesWithHeader.filter(matches).map(lineHit);
    },
  };
}

export interface ListRuleOptions extends Omit<Rule, 'check' | 'load'> {
  /** Regex sources to look out for. Each chunk is compiled into its own alternation. */
  list: string[];
  /** Remote list whose entries are merged into `list`. */
  data: RuleDataLoader<string[]>;
}

// Split a large list into several smaller parts to keep the regex small
const LIST_RULE_CHUNK_SIZE = 100;

/**
 * Builds a rule that flags lines containing any entry from `list`. Entries are
 * regex sources, so the rule is generic and reusable for any "list of things to
 * look out for" (hosts, tokens, file names, …). Large lists are split into
 * bounded alternations so the pattern stays cheap to compile and match.
 */
export function listRule(options: ListRuleOptions): Rule {
  const { list, data, ...info } = options;
  const loadData = remoteDataLoader(data);
  let patterns = compilePatterns(list);
  let compiledFrom: string[] = [];
  return {
    ...info,
    async load() {
      const { data: loaded, ...status } = await loadData();
      if (loaded !== compiledFrom) {
        patterns = compilePatterns([...list, ...loaded]);
        compiledFrom = loaded;
      }

      return status;
    },
    check: (file) => lineHits(file, ['any'], (line) => patterns.some((pattern) => line.matches(pattern))),
  };
}

function compilePatterns(entries: string[]): RegExp[] {
  const patterns: RegExp[] = [];
  for (let i = 0; i < entries.length; i += LIST_RULE_CHUNK_SIZE) {
    patterns.push(new RegExp(entries.slice(i, i + LIST_RULE_CHUNK_SIZE).join('|'), 'i'));
  }

  return patterns;
}

/**
 * True when at least one match starts outside quotes, so a quoted mention cannot hide a command later on the line.
 */
export function matchesUnquoted(text: string, pattern: RegExp): boolean {
  return [...text.matchAll(new RegExp(pattern, `${pattern.flags}g`))].some((match) => !isQuotedAt(text, match.index));
}
