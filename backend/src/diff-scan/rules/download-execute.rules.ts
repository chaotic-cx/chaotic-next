import { lineHit, lineHits, regexRule, type Rule } from './rule';
import { type ScannedLine } from './scanned-line';
import { feedsRunner, isDownloader } from './shell-pipeline';

/** `name=$(…)` or ``name=`…` ``, also with `local`, `export`, `declare` or `readonly` in front. */
const SUBSTITUTION_ASSIGNMENT =
  /^\s*(?:(?:local|export|declare|readonly)(?:\s+-\w+)*\s+)?([A-Za-z_][A-Za-z0-9_]*)=["']?(?:\$\(|`)/;
const EVAL_COMMAND = /(?<![-\w])eval\b/;
/** Remote fetch APIs of Python, Perl and Ruby. */
const INLINE_FETCH =
  /\burlopen\b|\burllib\b|\brequests\.get\b|\bLWP::|\bHTTP::Tiny\b|\bNet::HTTP\b|open-uri|\bURI\.open\b/;
/** Calls that run fetched content as code or as a command. */
const INLINE_RUN = /\bexec\s*\(|\beval\b|\bsystem\s*\(|\bos\.system\b|\bsubprocess\b/;

/** The variable name when the line assigns the output of a download, otherwise null. */
function downloadedVariable(line: ScannedLine): string | null {
  const name = line.text.match(SUBSTITUTION_ASSIGNMENT)?.[1];
  if (name === undefined) return null;

  return line.pipelines.some((pipeline) => pipeline.some(isDownloader)) ? name : null;
}

function referencesVariable(text: string, name: string): boolean {
  return new RegExp(`\\$\\{?${name}\\b`).test(text);
}

/**
 * Also finds pipes inside strings of other languages, such as `os.system("curl … | sh")`.
 */
const DOWNLOAD_TO_SHELL = /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+|doas\s+)?(?:ba|da|z)?sh\b/i;

const PIPE_EXEC_RULE: Rule = {
  id: 'CAUR-PIPE-EXEC',
  name: 'Download or decode piped into a runner',
  severity: 'critical',
  description:
    'Pipes downloaded or decoded content into a shell or interpreter, also through extra stages such as curl … | base64 -d | bash. The payload never exists as a reviewable file.',
  check: (file) =>
    lineHits(file, ['code'], (line) => line.matches(DOWNLOAD_TO_SHELL) || line.pipelines.some(feedsRunner)),
};

const EVAL_DOWNLOAD_RULE: Rule = {
  id: 'CAUR-EVAL-DOWNLOAD',
  name: 'Eval of downloaded content',
  severity: 'critical',
  description:
    'Stores the output of curl or wget in a variable and passes that variable to eval, so remote content runs as shell code.',
  check(file) {
    if (!file.isInScope(['code'])) return [];

    const lines = file.maskedLines.filter((line) => !line.isComment);
    const downloads = lines.flatMap((line) => {
      const name = downloadedVariable(line);
      return name === null ? [] : [{ line, name }];
    });
    return lines
      .filter((line) => EVAL_COMMAND.test(line.text))
      .flatMap((line) => {
        const source = downloads.find(
          (download) =>
            download.line.line < line.line &&
            (download.line.added || line.added) &&
            referencesVariable(line.text, download.name),
        );
        if (!source) return [];

        return [
          {
            ...lineHit(line),
            note: `Evaluates $${source.name}, assigned from a download on line ${source.line.line}`,
          },
        ];
      });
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
