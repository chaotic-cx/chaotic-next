import { deobfuscateLine, isCommentLine } from './diff-utils';
import { type Pipeline, shellPipelines } from './shell-pipeline';

/**
 * One line of the new file that the diff shows. Derived forms are computed once and shared by all rules.
 */
export class ScannedLine {
  private deobfuscatedText?: string;
  private parsedPipelines?: Pipeline[];

  constructor(
    readonly line: number,
    readonly text: string,
    readonly added: boolean,
  ) {}

  get deobfuscated(): string {
    return (this.deobfuscatedText ??= deobfuscateLine(this.text));
  }

  /**
   * Pipelines of the raw line and, when it differs, of the deobfuscated line.
   */
  get pipelines(): Pipeline[] {
    return (this.parsedPipelines ??= [...new Set([this.text, this.deobfuscated])].flatMap(shellPipelines));
  }

  get isComment(): boolean {
    return isCommentLine(this.text);
  }

  /**
   * Tests the raw and the deobfuscated text.
   */
  matches(pattern: RegExp): boolean {
    return pattern.test(this.text) || pattern.test(this.deobfuscated);
  }

  withText(text: string): ScannedLine {
    return text === this.text ? this : new ScannedLine(this.line, text, this.added);
  }
}
