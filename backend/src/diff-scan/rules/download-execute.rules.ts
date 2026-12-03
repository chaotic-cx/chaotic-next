import { deobfuscateLine, isCommentLine, isInScope, maskedVisibleLines, scannableLines } from './diff-utils';
import { regexRule, type Rule } from './rule';
import { feedsRunner, isDownloader, shellPipelines } from './shell-pipeline';

/** `name=$(…)` or ``name=`…` ``, also with `local`, `export`, `declare` or `readonly` in front. */
const SUBSTITUTION_ASSIGNMENT =
  /^\s*(?:(?:local|export|declare|readonly)(?:\s+-\w+)*\s+)?([A-Za-z_][A-Za-z0-9_]*)=["']?(?:\$\(|`)/;
const EVAL_COMMAND = /(?<![-\w])eval\b/;
/** Remote fetch APIs of Python, Perl and Ruby. */
const INLINE_FETCH =
  /\burlopen\b|\burllib\b|\brequests\.get\b|\bLWP::|\bHTTP::Tiny\b|\bNet::HTTP\b|open-uri|\bURI\.open\b/;
/** Calls that run fetched content as code or as a command. */
const INLINE_RUN = /\bexec\s*\(|\beval\b|\bsystem\s*\(|\bos\.system\b|\bsubprocess\b/;

/** Checks the raw and the deobfuscated line, so `cu""rl … | ba""sh` is found too. */
function pipesPayloadIntoRunner(text: string): boolean {
  return [text, deobfuscateLine(text)].some((variant) => shellPipelines(variant).some(feedsRunner));
}

/** The variable name when the line assigns the output of a download, otherwise null. */
function downloadedVariable(text: string): string | null {
  const name = text.match(SUBSTITUTION_ASSIGNMENT)?.[1];
  if (name === undefined) return null;

  const downloads = shellPipelines(text).some((pipeline) => pipeline.some(isDownloader));
  return downloads ? name : null;
}

function referencesVariable(text: string, name: string): boolean {
  return new RegExp(`\\$\\{?${name}\\b`).test(text);
}

const PIPE_EXEC_RULE: Rule = {
  id: 'CAUR-PIPE-EXEC',
  name: 'Download or decode piped into a runner',
  severity: 'critical',
  description:
    'Pipes downloaded or decoded content into a shell or interpreter, also through extra stages such as curl … | base64 -d | bash. The payload never exists as a reviewable file.',
  check(change) {
    if (!isInScope(change, ['code'])) return null;

    const hit = scannableLines(change).find((line) => !isCommentLine(line.text) && pipesPayloadIntoRunner(line.text));
    return hit ? { line: hit.line, match: hit.text.trim() } : null;
  },
};

const EVAL_DOWNLOAD_RULE: Rule = {
  id: 'CAUR-EVAL-DOWNLOAD',
  name: 'Eval of downloaded content',
  severity: 'critical',
  description:
    'Stores the output of curl or wget in a variable and passes that variable to eval, so remote content runs as shell code.',
  check(change) {
    if (!isInScope(change, ['code'])) return null;

    const lines = maskedVisibleLines(change).filter((line) => !isCommentLine(line.text));
    const assignments = lines
      .map((line) => ({ ...line, name: downloadedVariable(line.text) }))
      .filter((line): line is typeof line & { name: string } => line.name !== null);
    if (assignments.length === 0) return null;

    for (const line of lines) {
      if (!EVAL_COMMAND.test(line.text)) continue;

      const source = assignments.find(
        (assignment) =>
          assignment.line < line.line &&
          (assignment.added || line.added) &&
          referencesVariable(line.text, assignment.name),
      );
      if (source) {
        return {
          line: line.line,
          match: line.text.trim(),
          note: `Evaluates $${source.name}, assigned from a download on line ${source.line}`,
        };
      }
    }

    return null;
  },
};

const PASTE_HOSTS = ['0x0.st', 'paste.ee', 'pastebin.com', 'ptpb.pw', 'temp.sh', 'transfer.sh'];
/**
 * The lookbehind keeps hostnames like mypastebin.com out, mirroring the network
 * rules' host boundary; subdomains (evil.pastebin.com) still match via the label prefix.
 */
const pasteHostsPattern = new RegExp(
  `(?<![a-z0-9-])(?:[\\w-]+\\.)*(?:${PASTE_HOSTS.join('|').replace(/\./g, '\\.')})(?:/|\\s|$)`,
  'i',
);

export const DOWNLOAD_EXECUTE_RULES: Rule[] = [
  regexRule({
    id: 'DLE-001',
    name: 'Curl piped into a shell',
    severity: 'critical',
    description: 'Downloads remote content and executes it immediately.',
    pattern: /\bcurl\b[^|]*\|\s*(?:sudo\s+|doas\s+)?(?:ba|da|z)?sh\b/i,
  }),
  regexRule({
    id: 'DLE-002',
    name: 'Wget piped into a shell',
    severity: 'critical',
    description: 'Downloads remote content and executes it immediately.',
    pattern: /\bwget\b[^|]*\|\s*(?:sudo\s+|doas\s+)?(?:ba|da|z)?sh\b/i,
  }),
  regexRule({
    id: 'DLE-003',
    name: 'Download then execute',
    severity: 'critical',
    description: 'Downloads a file and makes it executable or runs it in one step.',
    pattern: /\b(?:curl|wget)\b[^\n]*\s(?:--output|-o|-O)\b\s*\S+[^\n]*(?:chmod\s+\+x|(?<![\w./])\.\/)/i,
    scopes: ['any'],
  }),
  regexRule({
    id: 'DLE-004',
    name: 'Download executed via substitution',
    severity: 'critical',
    description:
      'Feeds a curl/wget download straight into eval or a shell via command or process substitution, so the payload never exists as a reviewable file.',
    pattern:
      /\b(?:eval\s+|(?:ba|z|da|k)?sh\s+-c\s+)["']?\$\(\s*(?:curl|wget)\b|\b(?:ba|z|da|k)?sh\s+<\(\s*(?:curl|wget)\b/,
  }),
  regexRule({
    id: 'PASTE-001',
    name: 'Paste-site source URL',
    severity: 'critical',
    description:
      'References a paste/file-drop host; these are commonly used to stage payloads because content is unreviewable and ephemeral.',
    pattern: pasteHostsPattern,
  }),
  PIPE_EXEC_RULE,
  EVAL_DOWNLOAD_RULE,
  regexRule({
    id: 'CAUR-INLINE-FETCH-EXEC',
    name: 'Inline interpreter code that downloads and runs',
    severity: 'critical',
    description:
      'Passes inline Python, Perl or Ruby code that fetches remote content and runs it, e.g. python3 -c "exec(urlopen(…).read())".',
    pattern: new RegExp(
      `\\b(?:python[0-9.]*\\s+-c|perl\\s+-[eE]|ruby\\s+-e)\\s(?=.*(?:${INLINE_FETCH.source}))(?=.*(?:${INLINE_RUN.source}))`,
    ),
    scopes: ['code'],
  }),
];
