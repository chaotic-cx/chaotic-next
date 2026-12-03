import {
  addedLines,
  deobfuscateLine,
  isCommentLine,
  isInScope,
  maskedVisibleLines,
  removedLineTexts,
  type ScannableLine,
  scannableLines,
} from './diff-utils';
import { regexRule, type Rule } from './rule';

/** Flags between the subcommand and the package name, for example "npm install -g pkg". */
const PACKAGE_FLAGS = '(?:-{1,2}[\\w-]+\\s+)*';
const NPM_INSTALL_WITH_PACKAGE = new RegExp(
  `\\b(?:npm|bun|pnpm|yarn)\\s+(?:install|i|add)\\s+${PACKAGE_FLAGS}[^\\s\\\\-]` +
    `|\\b(?:npx|bunx)\\s+${PACKAGE_FLAGS}[^\\s\\\\-]` +
    `|\\b(?:pnpm|yarn)\\s+dlx\\s+${PACKAGE_FLAGS}[^\\s\\\\-]`,
);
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

function identitiesByPerson(lines: string[]): Map<string, Set<string>> {
  const identities = new Map<string, Set<string>>();
  for (const line of lines) {
    const identity = maintainerIdentity(line);
    if (!identity) continue;

    identities.set(identity.name, (identities.get(identity.name) ?? new Set<string>()).add(identity.email));
  }

  return identities;
}

/** Lockfile-pinned or offline invocations fetch nothing the reviewer cannot see. */
const PINNED_INVOCATION = /--frozen-lockfile|--offline|\bnpm\s+ci\b|file:\/\//;
/** Staging installs target the build sandbox or package dir, not the user system. */
const STAGING_TARGET = /\$?\{?(?:pkgdir|srcdir)\}?|(?:-C|--dir)\s+\.{1,2}\//;
const DEV_INSTALL = /(?:\s-D\b|\s--save-dev\b|\s--dev\b)/;
const BUILD_TOOL =
  /(?:electron-builder|electron-packager|@electron\/forge|@electron\/rebuild|node-gyp|\btsc\b|ts-node|rollup|better-sqlite3|hereby|tauri|\bvite\b|serve|escape-string-regexp|removeNPMAbsolutePaths|@electron\/remote)/;
const DESCRIPTIVE_ARRAY = /^\s*(?:optdepends|depends)\s*=/;

const NODE_INLINE_FLAG = /\bnode\s+(?:--(?:eval|print)|-[ep]\b|-pe\b)/;
/** Node APIs that reach the network, start processes or run built strings. */
const RISKY_NODE_CODE = new RegExp(
  [
    /\brequire\s*\(\s*['"`](?:node:)?(?:child_process|dgram|dns|http2?|https|net|tls|vm)['"`]/.source,
    /\bfrom\s+['"`](?:node:)?(?:child_process|dgram|dns|http2?|https|net|tls|vm)['"`]/.source,
    /\bimport\s*\(/.source,
    /\bfetch\s*\(/.source,
    /\beval\s*\(/.source,
    /\bFunction\s*\(/.source,
    /\bprocess\.binding\b/.source,
    /\bWebSocket\b/.source,
    /\bXMLHttpRequest\b/.source,
    /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\s*\(/.source,
  ].join('|'),
);
/** Upper bound for following an inline script across lines when its closing quote is missing. */
const MAX_INLINE_SCRIPT_LINES = 200;

/** A script that is only a variable or a command substitution, e.g. `node -e "$payload"`. */
const OPAQUE_SCRIPT = /^\s*(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$\([\s\S]*\)|`[\s\S]*`)\s*$/;

/**
 * Collects the quoted script after `node -e`, across lines until the closing
 * quote. Returns null when the script cannot be reviewed: an unquoted argument
 * (`node --eval file.js`) or a script that is only a variable (`node -e "$payload"`).
 */
function reviewableNodeScript(lines: ScannableLine[], index: number, scriptStart: string): string | null {
  const script = inlineNodeScript(lines, index, scriptStart);
  return script === null || OPAQUE_SCRIPT.test(script) ? null : script;
}

/** Collects the quoted script after `node -e`, across lines until the closing quote. */
function inlineNodeScript(lines: ScannableLine[], index: number, scriptStart: string): string | null {
  const rest = scriptStart.trimStart();
  const quote = rest[0];
  if (quote !== '"' && quote !== "'") return null;

  let script = '';
  let text = rest.slice(1);
  let previousLine = lines[index].line;
  for (let cursor = index; cursor < lines.length && cursor - index < MAX_INLINE_SCRIPT_LINES; cursor++) {
    if (cursor > index) {
      if (lines[cursor].line !== previousLine + 1) break;

      previousLine = lines[cursor].line;
      text = lines[cursor].text;
    }

    const close = closingQuoteIndex(text, quote);
    if (close !== -1) return script + text.slice(0, close);

    script += `${text}\n`;
  }

  return script;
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
function textAfterNodeFlag(text: string): string | null {
  for (const variant of [text, deobfuscateLine(text)]) {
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
    description: 'Installs or executes a named npm/bun/pnpm/yarn package during build or installation.',
    check(change) {
      if (!isInScope(change, ['pkgbuild', 'install'])) return null;

      for (const line of scannableLines(change)) {
        if (!NPM_INSTALL_WITH_PACKAGE.test(line.text)) continue;
        if (PINNED_INVOCATION.test(line.text) || STAGING_TARGET.test(line.text)) continue;
        if (DEV_INSTALL.test(line.text)) continue;
        if (BUILD_TOOL.test(line.text)) continue;
        if (DESCRIPTIVE_ARRAY.test(line.text)) continue;
        // Skip npx inside descriptive strings like optdepends=('npm: ... (npm i -g ...)')
        if (line.text.includes('optdepends') || line.text.includes('depends=')) continue;

        return { line: line.line, match: line.text.trim() };
      }

      return null;
    },
  },
  {
    id: 'NPM-001-INFO',
    name: 'Package manager staging install',
    severity: 'info',
    description: 'Lockfile-pinned or build-staging package manager invocation (reviewable).',
    informational: true,
    countsTowardMalwareScan: false,
    check(change) {
      if (!isInScope(change, ['pkgbuild', 'install'])) return null;

      for (const line of scannableLines(change)) {
        if (!NPM_INSTALL_WITH_PACKAGE.test(line.text)) continue;
        if (!PINNED_INVOCATION.test(line.text) && !STAGING_TARGET.test(line.text)) continue;

        return { line: line.line, match: line.text.trim(), note: 'Lockfile-pinned or build-staging invocation' };
      }

      return null;
    },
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
      'Executes inline JavaScript during build or installation. Scripts that use no network, process or eval APIs (for example package.json edits) are reported as a warning.',
    check(change) {
      if (!isInScope(change, ['pkgbuild', 'install'])) return null;

      const lines = maskedVisibleLines(change);
      for (const [index, line] of lines.entries()) {
        if (!line.added || isCommentLine(line.text)) continue;

        const scriptStart = textAfterNodeFlag(line.text);
        if (scriptStart === null) continue;

        const script = reviewableNodeScript(lines, index, scriptStart);
        if (script === null || RISKY_NODE_CODE.test(script)) return { line: line.line, match: line.text.trim() };

        return {
          line: line.line,
          match: line.text.trim(),
          severity: 'warning',
          note: 'Inline script uses no network, process or eval APIs',
        };
      }

      return null;
    },
  },
  regexRule({
    id: 'CAUR-NODE-CHILD-PROCESS',
    name: 'Node child_process usage',
    severity: 'critical',
    description: 'Inline JavaScript starts processes during build or installation.',
    pattern: /\bchild_process\b|\bexecSync\(|\bspawnSync\(/,
    scopes: ['pkgbuild', 'install'],
  }),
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
    pattern: /\.npm\/_cacache|\.bun\/install\/cache|~\/\.npm\b|~\/\.bun\b/,
  }),
  {
    id: 'CAUR-IDENTITY-SWAP',
    name: 'Maintainer email swapped',
    severity: 'warning',
    runsOn: ['mr-diff'],
    description: 'Replaces the email address of an existing maintainer or contributor while keeping their name.',
    check(change) {
      if (!isInScope(change, ['pkgbuild'])) return null;

      const previous = identitiesByPerson(removedLineTexts(change));
      if (previous.size === 0) return null;

      for (const line of addedLines(change)) {
        const identity = maintainerIdentity(line.text);
        if (!identity) continue;

        const oldEmails = previous.get(identity.name);
        if (oldEmails && !oldEmails.has(identity.email)) {
          return { line: line.line, match: line.text.trim(), note: `Email of ${identity.name} changed` };
        }
      }

      return null;
    },
  },
  {
    id: 'CAUR-CAMPAIGN-ACCOUNT',
    name: 'Known campaign account',
    severity: 'critical',
    description: 'References an account or email observed in previous malware campaigns.',
    check(change) {
      if (!isInScope(change, ['pkgbuild', 'install'])) return null;

      const hit = addedLines(change).find((line) => CAMPAIGN_EMAIL.test(line.text));
      return hit ? { line: hit.line, match: hit.text.trim() } : null;
    },
  },
];
