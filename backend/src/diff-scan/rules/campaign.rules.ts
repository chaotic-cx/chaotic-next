import { lineHit, lineHits, matchesUnquoted, regexRule, type Rule, type RuleHit } from './rule';
import { type ScannedFile } from './scanned-file';
import { type ScannedLine } from './scanned-line';
import { stripInlineComment } from './shell-text';

const VALUE_FLAG = '(?:--(?:cache|cache-folder|cwd|dir|loglevel|network-timeout|prefix|registry|store-dir)|-C)(?=\\s)';
const FLAG_VALUE = `(?:"[^"]*"|'[^']*'|[^\\s"'])+`;
const REDIRECTION = '(?:&|\\d*)[<>]';
/**
 * Flags with their values and redirections between the subcommand and the package name, for example "npm install -g pkg".
 */
const PACKAGE_FLAGS =
  `(?:(?:${VALUE_FLAG}\\s+${FLAG_VALUE}|(?!${VALUE_FLAG})-{1,2}[\\w-]+(?:=${FLAG_VALUE})?` +
  `|${REDIRECTION}[<>]?\\s*\\S+)\\s+)*`;
const PACKAGE_NAME_START = `(?!${REDIRECTION})[^\\s\\\\&|;#)-]`;
const NAMED_PACKAGE = `${PACKAGE_FLAGS}${PACKAGE_NAME_START}`;
const NPM_INSTALL_WITH_PACKAGE = new RegExp(
  `\\b(?:npm|bun|pnpm|yarn)\\s+(?:install|i|add)\\s+${NAMED_PACKAGE}` +
    `|\\b(?:npx|bunx)\\s+${NAMED_PACKAGE}` +
    `|\\b(?:pnpm|yarn)\\s+dlx\\s+${NAMED_PACKAGE}`,
);
const ANY_INSTALL = /\b(?:npm|bun|pnpm|yarn)\s+(?:install|i|ci|add)\b/;
const CAMPAIGN_ACCOUNTS = [
  'annikkitikkanen',
  'catringiess',
  'custodiatovar',
  'dominikgross',
  'fardewoak',
  'herbsobering',
  'krisztinavarga',
  'laurentbavaud',
  'meryemplath',
  'plyshka',
  'skarbricat',
  'veramagalhaes',
  'vitoriapires',
  'zsomborzabo',
];

const MAINTAINER_LINE = /^#\s*(?:Maintainer|Contributor):\s*([^<]+?)\s*<([^>]+)>/;
const CAMPAIGN_EMAIL = new RegExp(`\\b(?:${CAMPAIGN_ACCOUNTS.join('|')})@`, 'i');

function maintainerIdentity(text: string): { name: string; email: string } | null {
  const match = text.match(MAINTAINER_LINE);
  if (!match) return null;

  return { name: match[1].trim(), email: match[2].trim().toLowerCase() };
}

function identitiesByPerson(lines: readonly string[]): Map<string, Set<string>> {
  const identities = new Map<string, Set<string>>();
  for (const line of lines) {
    const identity = maintainerIdentity(line);
    if (!identity) continue;

    identities.set(identity.name, (identities.get(identity.name) ?? new Set<string>()).add(identity.email));
  }

  return identities;
}

/** Lockfile-pinned or offline invocations fetch nothing the reviewer cannot see. */
const PINNED_INVOCATION = /--frozen-lockfile(?![=\w-])|--offline(?![=\w-])|\bnpm\s+ci\b|file:\/\//;
/** Staging installs target the build sandbox or package dir, not the user system. */
const STAGING_TARGET = /\$?\{?(?:pkgdir|srcdir)\}?|(?:-C|--dir)\s+\.{1,2}\//;
const DEV_INSTALL = /(?:\s-D\b|\s--save-dev\b|\s--dev\b)/;
const BUILD_TOOL =
  /(?:^|[\s"'])(?:electron-builder|electron-packager|electron-vite|@electron\/(?:forge|rebuild|remote)|@tauri-apps\/cli|node-gyp|tsc|vue-tsc|typescript|ts-node|rollup|better-sqlite3|hereby|tauri|vite|serve|escape-string-regexp|removeNPMAbsolutePaths)(?=$|[\s"'@;&|)])/;
const DESCRIPTIVE_ARRAY = /^\s*(?:opt|make|check)?depends(?:_\w+)?\+?=\s*\(/;

type PackageFetch = 'unpinned' | 'staging';

/**
 * Classifies a package manager call that names a package. Install scriptlets run on the user system, so
 * nothing there counts as staging or as a build tool, and an install from package.json counts too.
 */
function packageFetch(file: ScannedFile, line: ScannedLine): PackageFetch | null {
  const text = stripInlineComment(line.text);
  const namesPackage = NPM_INSTALL_WITH_PACKAGE.test(text);
  if (file.isInScope(['install'])) return namesPackage || matchesUnquoted(text, ANY_INSTALL) ? 'unpinned' : null;
  if (DESCRIPTIVE_ARRAY.test(text) || !namesPackage) return null;
  if (PINNED_INVOCATION.test(text) || STAGING_TARGET.test(text)) return 'staging';

  return DEV_INSTALL.test(text) || BUILD_TOOL.test(text) ? null : 'unpinned';
}

/**
 * Catches scripts that reach node without an inline flag, for example through a heredoc.
 */
const CHILD_PROCESS_MODULE = /\bchild_process\b/;
const NODE_INLINE_FLAG = /\bnode\s+(?:--(?:eval|print)|-[ep]\b|-pe\b)/;
/**
 * Modules other than harmless built-ins and package files, and APIs that reach
 * the network, start processes, run built strings or hide a name.
 */
const RISKY_NODE_CODE = new RegExp(
  [
    /\brequire\b(?!\.resolve\s*\(|\s*\(\s*(['"`])(?:(?:node:)?(?:assert|crypto|fs|fs\/promises|os|path|url|util)|\.{1,2}\/[^'"`]+|[^'"`]+\.json)\1\s*\))/
      .source,
    /\bfrom\s+['"`](?:node:)?(?:child_process|dgram|dns|http2?|https|net|tls|vm)['"`]/.source,
    /\bimport\s*\(/.source,
    /\bfetch\s*\(/.source,
    /\beval\s*\(/.source,
    /\bFunction\s*\(/.source,
    /\bprocess\s*(?:\.\s*binding\b|\[)/.source,
    /\b(?:constructor|getBuiltinModule|global|globalThis|mainModule|Reflect)\b/.source,
    /\]\s*\(/.source,
    /\\[ux]/.source,
    /\bWebSocket\b/.source,
    /\bXMLHttpRequest\b/.source,
    /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\s*\(/.source,
  ].join('|'),
);
/** Upper bound for following an inline script across lines when its closing quote is missing. */
const MAX_INLINE_SCRIPT_LINES = 200;

/**
 * Shell expansions in a double-quoted script, except the makepkg metadata variables that version edits use.
 */
const OPAQUE_EXPANSION =
  /(?<!\\)(?:`|\$(?!\{?(?:CARCH|PWD|_?pkgname|_?pkgver|epoch|pkgbase|pkgdir|pkgrel|srcdir|startdir)\b)[A-Za-z0-9_{(@*])/;
const ESCAPED_IN_DOUBLE_QUOTES = /\\(["\\$`])/g;
/**
 * Bash joins text right after the closing quote to the script.
 */
const SCRIPT_END = /^(?:$|[\s;&|)<>`])/;

/**
 * Collects the quoted script after `node -e`, across lines until the closing
 * quote, as node receives it. Returns null when the script cannot be reviewed:
 * an unquoted argument (`node --eval file.js`), text joined to the closing
 * quote, or shell expansions (`node -e "$payload"`).
 */
function reviewableNodeScript(lines: readonly ScannedLine[], index: number, scriptStart: string): string | null {
  const rest = scriptStart.trimStart();
  const quote = rest[0];
  if (quote !== '"' && quote !== "'") return null;

  let script = '';
  let text = rest.slice(1);
  let previousLine = lines[index].line;
  for (let cursor = index; cursor < lines.length && cursor - index < MAX_INLINE_SCRIPT_LINES; cursor++) {
    if (cursor > index) {
      if (lines[cursor].line !== previousLine + 1) return null;

      previousLine = lines[cursor].line;
      text = lines[cursor].text;
    }

    const close = closingQuoteIndex(text, quote);
    if (close !== -1) {
      if (!SCRIPT_END.test(text.slice(close + 1))) return null;

      const complete = script + text.slice(0, close);
      if (quote === "'") return complete;

      return OPAQUE_EXPANSION.test(complete) ? null : complete.replace(ESCAPED_IN_DOUBLE_QUOTES, '$1');
    }

    script += `${text}\n`;
  }

  return null;
}

function closingQuoteIndex(text: string, quote: string): number {
  for (let index = 0; index < text.length; index++) {
    if (quote === '"' && text[index] === '\\') {
      index++;
      continue;
    }
    if (text[index] === quote) return index;
  }

  return -1;
}

/** Finds the `node -e` flag in the raw or deobfuscated line and returns the text after it. */
function textAfterNodeFlag(line: ScannedLine): string | null {
  for (const variant of [line.text, line.deobfuscated]) {
    const match = variant.match(NODE_INLINE_FLAG);
    if (match) return variant.slice((match.index ?? 0) + match[0].length);
  }

  return null;
}

export const CAMPAIGN_RULES: Rule[] = [
  {
    id: 'NPM-001',
    name: 'Package manager fetch at build/install time',
    severity: 'critical',
    buildStepSeverity: 'warning',
    description:
      'Installs or executes a named npm/bun/pnpm/yarn package during build or installation. In install scriptlets every package manager install counts.',
    check: (file) => lineHits(file, ['pkgbuild', 'install'], (line) => packageFetch(file, line) === 'unpinned'),
  },
  {
    id: 'NPM-001-INFO',
    name: 'Package manager staging install',
    severity: 'info',
    description: 'Lockfile-pinned or build-staging package manager invocation (reviewable).',
    informational: true,

    check: (file) =>
      lineHits(file, ['pkgbuild', 'install'], (line) => packageFetch(file, line) === 'staging').map((hit) => ({
        ...hit,
        note: 'Lockfile-pinned or build-staging invocation',
      })),
  },
  regexRule({
    id: 'NPM-002',
    name: 'Known malicious package',
    severity: 'critical',
    description: 'References a package known from campaigns.',
    pattern: /\b(?:atomic-lockfile|lockfile-js|js-digest)\b/,
  }),
  {
    id: 'CAUR-NODE-EVAL',
    name: 'Inline Node.js evaluation',
    severity: 'critical',
    description:
      'Executes inline JavaScript or loads child_process during build or installation. Scripts that use no network, process or eval APIs (for example package.json edits) are reported as a warning.',
    check(file) {
      if (!file.isInScope(['pkgbuild', 'install'])) return [];

      return file.maskedLines.flatMap((line, index, lines) => {
        if (!line.added || line.isComment) return [];
        if (line.matches(CHILD_PROCESS_MODULE)) return [lineHit(line)];

        const scriptStart = textAfterNodeFlag(line);
        if (scriptStart === null) return [];

        const script = reviewableNodeScript(lines, index, scriptStart);
        if (script === null || RISKY_NODE_CODE.test(script)) return [lineHit(line)];

        return [
          { ...lineHit(line), severity: 'warning', note: 'Inline script uses no network, process or eval APIs' },
        ] satisfies RuleHit[];
      });
    },
  },
  regexRule({
    id: 'CAUR-DENO-FETCH',
    name: 'Deno script execution',
    severity: 'critical',
    description: 'Fetches and runs Deno code at build or install time.',
    pattern: /\bdeno\s+(?:install|run|eval)\b/,
    scopes: ['pkgbuild', 'install'],
  }),
  regexRule({
    id: 'CAUR-NPM-CACHE',
    name: 'User cache directory access',
    severity: 'info',
    description: 'Touches npm/bun user cache directories.',
    informational: true,
    pattern: /\.npm\/_cacache|\.bun\/install\/cache|~\/\.npm\b|~\/\.bun\b/,
  }),
  {
    id: 'CAUR-IDENTITY-SWAP',
    name: 'Maintainer email swapped',
    severity: 'warning',
    runsOn: ['mr-diff'],
    description: 'Replaces the email address of an existing maintainer or contributor while keeping their name.',
    check(file) {
      if (!file.isInScope(['pkgbuild'])) return [];

      const previous = identitiesByPerson(file.removedTexts);
      return file.addedLines.flatMap((line) => {
        const identity = maintainerIdentity(line.text);
        const oldEmails = identity && previous.get(identity.name);
        if (!oldEmails || oldEmails.has(identity.email)) return [];

        return [{ ...lineHit(line), note: `Email of ${identity.name} changed` }];
      });
    },
  },
  {
    id: 'CAUR-CAMPAIGN-ACCOUNT',
    name: 'Known campaign account',
    severity: 'critical',
    description: 'References an account or email observed in previous malware campaigns.',
    check: (file) =>
      file.isInScope(['pkgbuild', 'install'])
        ? file.addedLines.filter((line) => CAMPAIGN_EMAIL.test(line.text)).map(lineHit)
        : [],
  },
];
