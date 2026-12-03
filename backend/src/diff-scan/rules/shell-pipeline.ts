import { posix } from 'node:path';

export interface PipelineStage {
  command: string;
  args: string[];
}

/** One pipeline is the list of stages joined by `|`. */
export type Pipeline = PipelineStage[];

/** Stands in for a command or process substitution, whose content is split as its own pipelines. */
const SUBSTITUTION_PLACEHOLDER = '__substitution__';
const ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/;
const REDIRECTION = /^\d*[<>]/;
/** Commands that run the next word as the real command. Their own flags are skipped. */
const COMMAND_WRAPPERS = new Set(['command', 'doas', 'env', 'exec', 'nohup', 'sudo', 'time']);

const DOWNLOADERS = new Set(['curl', 'nc', 'ncat', 'socat', 'wget']);

const DECOMPRESS_FLAGS = new Set(['-d', '-dc', '-cd', '--decompress', '--uncompress']);
const DECODE_FLAGS = new Set(['-d', '-di', '-id', '--decode']);

/** Decoders that need a flag to decode, keyed by command. */
const FLAG_DECODERS = new Map<string, ReadonlySet<string>>([
  ['base32', DECODE_FLAGS],
  ['base64', DECODE_FLAGS],
  ['basenc', DECODE_FLAGS],
  ['bzip2', DECOMPRESS_FLAGS],
  ['gzip', DECOMPRESS_FLAGS],
  ['lzma', DECOMPRESS_FLAGS],
  ['openssl', new Set(['-d'])],
  ['xxd', new Set(['-r', '-rp', '-pr'])],
  ['xz', DECOMPRESS_FLAGS],
  ['zstd', DECOMPRESS_FLAGS],
]);

/** Decoders that always decode. */
const PLAIN_DECODERS = new Set(['bunzip2', 'bzcat', 'gunzip', 'lzcat', 'unxz', 'unzstd', 'xzcat', 'zcat', 'zstdcat']);

/** Runners and the flags that pass inline code, which means stdin is data and not the script. */
const SHELL_INLINE_FLAGS: ReadonlySet<string> = new Set(['-c']);
const RUNNERS = new Map<string, ReadonlySet<string>>([
  ['.', new Set()],
  ['ash', SHELL_INLINE_FLAGS],
  ['bash', SHELL_INLINE_FLAGS],
  ['dash', SHELL_INLINE_FLAGS],
  ['ksh', SHELL_INLINE_FLAGS],
  ['lua', new Set(['-e'])],
  ['node', new Set(['-e', '--eval', '-p', '--print', '-pe'])],
  ['perl', new Set(['-e', '-E'])],
  ['php', new Set(['-r'])],
  ['ruby', new Set(['-e'])],
  ['sh', SHELL_INLINE_FLAGS],
  ['source', new Set()],
  ['zsh', SHELL_INLINE_FLAGS],
]);
const PYTHON_RUNNER = /^python[0-9.]*$/;
const PYTHON_INLINE_FLAGS: ReadonlySet<string> = new Set(['-c', '-m']);
const STDIN_SCRIPT_ARGS = new Set(['-', '/dev/stdin']);
const STDIN_FLAG = '-s';
const END_OF_OPTIONS = '--';

/** Tools that send data to a remote host. */
const NETWORK_SENDERS = new Set([...DOWNLOADERS, 'ssh', 'telnet']);
/** Copy tools that only reach the network when an argument names a remote host (`host:path`). */
const REMOTE_COPY_TOOLS = new Set(['rsync', 'scp']);
const REMOTE_PATH = /^(?:[\w.-]+@)?[\w.-]+:(?!\/\/)/;
/** xargs options that take a separate value, so the value is not the command. */
const XARGS_VALUE_OPTIONS = new Set(['-E', '-I', '-L', '-P', '-a', '-d', '-n', '-s']);

/**
 * Splits shell text into pipelines. Command lists (`;`, `&&`, `||`, `&`) start a
 * new pipeline, `|` starts a new stage. Quotes are respected, and the content
 * of `$(…)`, backticks and `<(…)` is split as additional pipelines.
 */
export function shellPipelines(text: string): Pipeline[] {
  const { pipelines, substitutions } = new TopLevelSplitter(text).split();
  const parsed = pipelines
    .map((stages) => stages.map(parseStage).filter((stage): stage is PipelineStage => stage !== null))
    .filter((pipeline) => pipeline.length > 0);
  return [...parsed, ...substitutions.flatMap(shellPipelines)];
}

export function isDownloader(stage: PipelineStage): boolean {
  return DOWNLOADERS.has(stage.command);
}

export function isDecoder(stage: PipelineStage): boolean {
  if (PLAIN_DECODERS.has(stage.command)) return true;

  const flags = FLAG_DECODERS.get(stage.command);
  return flags !== undefined && stage.args.some((arg) => flags.has(arg));
}

/** True when the stage runs its stdin as a script, e.g. `bash`, `sh -s`, `python3 -`. */
export function runsStdin(stage: PipelineStage): boolean {
  const inlineFlags = runnerInlineFlags(stage.command);
  if (inlineFlags === null) return false;
  if (stage.args.some((arg) => inlineFlags.has(arg))) return false;
  if (stage.args.includes(STDIN_FLAG)) return true;

  const script = firstPositional(stage.args);
  return script === null || STDIN_SCRIPT_ARGS.has(script);
}

/** True when the stage sends data over the network, also through `xargs curl …`. */
export function sendsToNetwork(stage: PipelineStage): boolean {
  const effective = unwrapXargs(stage);
  if (NETWORK_SENDERS.has(effective.command)) return true;

  return REMOTE_COPY_TOOLS.has(effective.command) && effective.args.some((arg) => REMOTE_PATH.test(arg));
}

/** True when a downloader or decoder stage feeds a later stage that runs its input. */
export function feedsRunner(pipeline: Pipeline): boolean {
  const firstSource = pipeline.findIndex((stage) => isDownloader(stage) || isDecoder(stage));
  if (firstSource === -1) return false;

  return pipeline.slice(firstSource + 1).some(runsStdin);
}

function runnerInlineFlags(command: string): ReadonlySet<string> | null {
  if (PYTHON_RUNNER.test(command)) return PYTHON_INLINE_FLAGS;

  return RUNNERS.get(command) ?? null;
}

function firstPositional(args: string[]): string | null {
  for (const arg of args) {
    if (arg === END_OF_OPTIONS) return null;
    if (REDIRECTION.test(arg)) continue;
    if (arg === '-' || !arg.startsWith('-')) return arg;
  }

  return null;
}

function unwrapXargs(stage: PipelineStage): PipelineStage {
  if (stage.command !== 'xargs') return stage;

  let index = 0;
  while (index < stage.args.length && stage.args[index].startsWith('-')) {
    index += XARGS_VALUE_OPTIONS.has(stage.args[index]) ? 2 : 1;
  }

  const inner = stage.args[index];
  if (inner === undefined) return stage;

  return { command: posix.basename(inner), args: stage.args.slice(index + 1) };
}

function parseStage(text: string): PipelineStage | null {
  const words = text
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '')
    .map((word) => word.replace(/["']/g, ''));

  let index = 0;
  while (index < words.length && ASSIGNMENT_PREFIX.test(words[index])) index++;

  while (index < words.length && COMMAND_WRAPPERS.has(words[index])) {
    index++;
    while (index < words.length && (words[index].startsWith('-') || ASSIGNMENT_PREFIX.test(words[index]))) index++;
  }

  const command = words[index];
  if (command === undefined || command === SUBSTITUTION_PLACEHOLDER) return null;

  return { command: posix.basename(command), args: words.slice(index + 1) };
}

interface SplitResult {
  pipelines: string[][];
  substitutions: string[];
}

/** Operators that end the current pipeline. */
const LIST_OPERATORS = new Set(['&&', '||']);
const LIST_SEPARATORS = new Set([';', '\n', '&']);
const PIPE = '|';
/** `|&` pipes stdout and stderr into the next stage. */
const PIPE_WITH_STDERR = '|&';

/** Walks the text once and cuts it at top-level list and pipe operators. */
class TopLevelSplitter {
  private readonly pipelines: string[][] = [];
  private readonly substitutions: string[] = [];
  private stages: string[] = [];
  private current = '';
  private quote: '"' | "'" | null = null;

  constructor(private readonly text: string) {}

  split(): SplitResult {
    let index = 0;
    while (index < this.text.length) {
      const consumed = this.step(index);
      if (consumed === null) break;

      index += consumed;
    }

    this.endPipeline();

    return { pipelines: this.pipelines, substitutions: this.substitutions };
  }

  /** Handles the character at `index` and returns how many characters it used, or null at a comment. */
  private step(index: number): number | null {
    const char = this.text[index];
    if (this.quote === "'") return this.singleQuoted(char);
    if (char === '\\') return this.escaped(index);

    const substitutionEnd = substitutionCloseIndex(this.text, index);
    if (substitutionEnd !== null) return this.substitution(index, substitutionEnd);
    if (char === '"' || char === "'" || this.quote === '"') return this.quoted(char);
    if (char === '#' && (this.current === '' || /\s$/.test(this.current))) return null;

    return this.operator(index);
  }

  private singleQuoted(char: string): number {
    if (char === "'") {
      this.quote = null;
    }

    this.current += char;

    return 1;
  }

  private escaped(index: number): number {
    this.current += this.text.slice(index, index + 2);
    return 2;
  }

  private substitution(index: number, end: number): number {
    const openerLength = this.text[index] === '`' ? 1 : 2;
    this.substitutions.push(this.text.slice(index + openerLength, end));
    this.current += ` ${SUBSTITUTION_PLACEHOLDER} `;

    return end - index + 1;
  }

  /** Tracks double quotes and opening single quotes. A single quote inside double quotes is text. */
  private quoted(char: string): number {
    if (char === '"') {
      this.quote = this.quote === '"' ? null : '"';
    } else if (char === "'" && this.quote === null) {
      this.quote = "'";
    }

    this.current += char;

    return 1;
  }

  private operator(index: number): number {
    const char = this.text[index];
    const pair = this.text.slice(index, index + 2);
    if (LIST_OPERATORS.has(pair)) {
      this.endPipeline();
      return 2;
    }
    if (pair === PIPE_WITH_STDERR || char === PIPE) {
      this.endStage();
      return pair === PIPE_WITH_STDERR ? 2 : 1;
    }
    if (LIST_SEPARATORS.has(char) && !(char === '&' && isRedirectionAmpersand(this.text, index))) {
      this.endPipeline();
      return 1;
    }

    this.current += char;

    return 1;
  }

  private endStage(): void {
    this.stages.push(this.current);
    this.current = '';
  }

  private endPipeline(): void {
    this.endStage();
    this.pipelines.push(this.stages);
    this.stages = [];
  }
}

/** `2>&1`, `&>file` and `>&2` use `&` as part of a redirection, not as a list operator. */
function isRedirectionAmpersand(text: string, index: number): boolean {
  return text[index - 1] === '>' || text[index - 1] === '<' || text[index + 1] === '>';
}

/** Returns the index of the closing character when a substitution opens at `index`, otherwise null. */
function substitutionCloseIndex(text: string, index: number): number | null {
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
