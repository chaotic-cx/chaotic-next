import {
  braceAlternatives,
  concat,
  FieldBuilder,
  type Fragment,
  known,
  lengthOf,
  sliceBounds,
  transformCase,
  transformText,
  unknown,
} from './bash-expansion';
import {
  anyChar,
  bracketToken,
  type GlobToken,
  literalTokens,
  replaceMatches,
  stripPrefix,
  stripSuffix,
} from './bash-glob';
import {
  type Assignment,
  type Command,
  type CompoundList,
  type Function as FunctionNode,
  type ParameterDefaultOperation,
  type ParameterExpansionPart,
  type ParameterOperation,
  parse,
  type Statement,
  type Word,
  type WordPart,
} from 'unbash';

export interface ArrayElement extends Fragment {
  /**
   * Offset of the element's word in the evaluated text.
   */
  offset: number;
}

/**
 * Doubling (`a=$a$a`) and nested loops grow without bound, so the total work has a limit.
 */
const MAX_STEPS = 2_000_000;
const MAX_CALL_DEPTH = 8;

const IDENTIFIER = /^[A-Za-z_]\w*$/;
const INTEGER = /^\s*-?\d+\s*$/;
const ARRAY_ASSIGNMENT = /^[A-Za-z_]\w*\+?=\(/;
const ASSOCIATIVE_ELEMENT = /^\[[^\]]+\]\+?=/;
const DECLARATION_COMMANDS = new Set(['declare', 'export', 'local', 'readonly', 'typeset']);
/**
 * Builtins that write variables with values from outside the PKGBUILD text.
 */
const INPUT_COMMANDS = new Set(['mapfile', 'printf', 'read', 'readarray']);
/**
 * `source` and `source_<arch>`. Every assignment to them stays visible, so a later or unreachable one cannot hide a download.
 */
export const SOURCE_ARRAY =
  /^source(?:_(?:aarch|amd64|arm|i[3-6]86|loong|mips|pentium|powerpc|ppc|riscv|s390|x86)\w*)?$/;

export function parseAssignedValue(source: string): Assignment['value'] | undefined {
  const command = parse(`_=${source}`).commands[0]?.command;
  const assignment = command?.type === 'Command' ? command.prefix[0] : undefined;
  return assignment?.type === 'Assignment' ? assignment.value : undefined;
}

/**
 * Evaluates the global scope of a PKGBUILD in order, without execution. Conditions are not evaluated:
 * every branch runs, so the last scalar value wins and array values of all branches are kept.
 */
export class PkgbuildEvaluator {
  readonly variables: Map<string, ArrayElement[]>;
  /**
   * True when the text is not complete bash, as in a clipped diff, or when the evaluation hit its limit.
   */
  isIncomplete = false;

  private readonly functions = new Map<string, FunctionNode>();
  private remainingSteps = MAX_STEPS;
  private callDepth = 0;

  constructor(inherited: ReadonlyMap<string, Fragment> = new Map()) {
    this.variables = new Map([...inherited].map(([name, value]) => [name, [{ ...value, offset: 0 }]]));
  }

  run(text: string): void {
    const script = parse(text);
    if (script.errors?.length) {
      this.isIncomplete = true;
    }

    this.runStatements(script.commands, false);
  }

  /**
   * Expands one word to a single value, as an assignment does.
   */
  expandValue(word: Word): Fragment {
    if (!this.spend(word.text.length + 1)) return unknown(word.text);
    if (word.parts === undefined) return known(word.value);

    return this.joinParts(word.parts);
  }

  private joinParts(parts: readonly WordPart[]): Fragment {
    const fields = new FieldBuilder(false);
    for (const part of parts) this.appendPart(fields, part, false);

    return fields.finish()[0] ?? known('');
  }

  private spend(steps: number): boolean {
    this.remainingSteps -= steps;
    if (this.remainingSteps >= 0) return true;

    this.isIncomplete = true;

    return false;
  }

  private runStatements(statements: readonly Statement[], isConditional: boolean): void {
    for (const statement of statements) {
      if (!this.spend(1)) return;

      this.runNode(statement.command, isConditional);
    }
  }

  private runNode(node: Statement['command'] | CompoundList, isConditional: boolean): void {
    switch (node.type) {
      case 'Command':
        this.runCommand(node, isConditional);
        break;
      case 'Function':
        this.functions.set(node.name.value, node);
        break;
      case 'AndOr':
        node.commands.forEach((command, index) => this.runNode(command, isConditional || index > 0));
        break;
      case 'Redirected':
        this.runNode(node.command, isConditional);
        break;
      case 'CompoundList':
        this.runStatements(node.commands, isConditional);
        break;
      case 'BraceGroup':
        this.runStatements(node.body.commands, isConditional);
        break;
      case 'If':
        for (const branch of [node, ...node.elif]) {
          this.runStatements(branch.clause.commands, true);
          this.runStatements(branch.then.commands, true);
        }

        if (node.else) {
          this.runStatements(node.else.commands, true);
        }

        break;
      case 'Case':
        for (const item of node.items) this.runStatements(item.body.commands, true);

        break;
      case 'For':
        for (const item of (node.wordlist ?? []).flatMap((word) => this.expandWord(word))) {
          if (!this.spend(1)) return;

          this.variables.set(node.name.value, [{ ...item, offset: node.name.pos }]);
          this.runStatements(node.body.commands, true);
        }

        break;
      case 'While':
      case 'ArithmeticFor':
      case 'Select':
        this.runStatements(node.body.commands, true);
        break;
    }
  }

  private runCommand(command: Command, isConditional: boolean): void {
    if (command.name === undefined) {
      this.assignAll(command.prefix, isConditional);
      return;
    }

    const name = command.name.value;
    const words = command.args.filter((arg) => arg.type === 'Word');
    if (DECLARATION_COMMANDS.has(name)) {
      this.assignAll(command.args, isConditional);
    } else if (name === 'eval') {
      for (const { text, pos } of words.filter((word) => ARRAY_ASSIGNMENT.test(word.text))) {
        // The padding keeps the offsets of the nested words valid in the outer text.
        this.runStatements(parse(' '.repeat(pos) + text).commands, isConditional);
      }
    } else if (name === ':') {
      // `: "${name:=default}"` assigns while bash expands the argument.
      for (const word of words) this.expandValue(word);
    } else if (name === 'unset' && !isConditional) {
      for (const word of words.filter(({ value }) => !SOURCE_ARRAY.test(value))) this.variables.delete(word.value);
    } else if (INPUT_COMMANDS.has(name)) {
      for (const { value, pos } of words.filter((word) => IDENTIFIER.test(word.value))) {
        this.variables.set(value, [{ ...unknown(`$${value}`), offset: pos }]);
      }
    } else {
      this.callFunction(name, isConditional);
    }
  }

  private callFunction(name: string, isConditional: boolean): void {
    const definition = this.functions.get(name);
    if (definition === undefined || this.callDepth >= MAX_CALL_DEPTH) return;

    this.callDepth++;
    this.runNode(definition.body, isConditional);
    this.callDepth--;
  }

  private assignAll(items: Command['prefix'] | Command['args'], isConditional: boolean): void {
    for (const item of items) {
      if (item.type === 'Assignment') {
        this.assign(item, isConditional);
      }
    }
  }

  private assign({ name, value, append, index, pos }: Assignment, isConditional: boolean): void {
    const previous = this.variables.get(name) ?? [];
    if (!this.spend(previous.length)) return;
    if (value.type === 'ArrayValue') {
      const isAssociative = value.elements.some((element) => ASSOCIATIVE_ELEMENT.test(element.text));
      const elements = isAssociative
        ? [{ ...unknown(`$${name}`), offset: pos }]
        : value.elements.flatMap((word) => this.expandWord(word).map((field) => ({ ...field, offset: word.pos })));
      const keepsPrevious = append || isConditional || SOURCE_ARRAY.test(name);
      // `name=(${name[@]} more)` appends, so the previous elements are already in the new value.
      const isSelfAppend = value.elements.some((element) => element.text.includes(`{${name}[`));
      const repeated = new Set(isSelfAppend ? elements.map((element) => element.text) : []);
      const kept = keepsPrevious ? previous.filter((element) => !repeated.has(element.text)) : [];
      this.variables.set(name, [...kept, ...elements]);

      return;
    }

    // An array without its closing parenthesis parses as one word.
    if (value.text.startsWith('(')) return;

    const target = index === undefined ? 0 : this.arrayIndex(index, previous.length);
    if (target === null || target > previous.length) return;

    const expanded = this.expandValue(value);
    const base = previous[target];
    const element = { ...(append && base ? concat(base, expanded) : expanded), offset: value.pos };
    this.variables.set(name, index === undefined ? [element] : previous.toSpliced(target, 1, element));
  }

  private arrayIndex(word: Word, length: number): number | null {
    const index = this.integerOf(word);
    return index !== null && index < 0 ? length + index : index;
  }

  private expandWord(word: Word): Fragment[] {
    if (!this.spend(word.text.length + 1)) return [unknown(word.text)];
    if (word.parts === undefined) return [known(word.value)];

    for (const part of word.parts) {
      const alternatives = part.type === 'BraceExpansion' ? braceAlternatives(part) : null;
      if (alternatives !== null) {
        const head = word.text.slice(0, part.pos - word.pos);
        const tail = word.text.slice(part.end - word.pos);
        return alternatives.flatMap((alternative) => this.expandSource(head + alternative + tail));
      }
    }

    const fields = new FieldBuilder(true);
    for (const part of word.parts) this.appendPart(fields, part, false);

    return fields.finish();
  }

  private expandSource(text: string): Fragment[] {
    const value = parseAssignedValue(`(${text})`);
    if (value?.type !== 'ArrayValue') return [unknown(text)];

    return value.elements.flatMap((word) => this.expandWord(word));
  }

  private appendPart(fields: FieldBuilder, part: WordPart, isQuoted: boolean): void {
    switch (part.type) {
      case 'Literal':
      case 'SingleQuoted':
      case 'AnsiCQuoted':
        fields.append(known(part.value));
        break;
      case 'DoubleQuoted':
      case 'LocaleString':
        fields.append(known(''));
        for (const child of part.parts) this.appendPart(fields, child, true);

        break;
      case 'SimpleExpansion':
      case 'ParameterExpansion':
        this.appendExpansion(fields, part.type === 'SimpleExpansion' ? null : part, part.text, isQuoted);
        break;
      case 'Glob':
      case 'ExtendedGlob':
      case 'BraceExpansion':
        fields.append(part.parts?.some((child) => child.type !== 'Literal') ? unknown(part.text) : known(part.text));
        break;
      default:
        fields.append(unknown(part.text));
    }
  }

  private appendExpansion(
    fields: FieldBuilder,
    part: ParameterExpansionPart | null,
    text: string,
    isQuoted: boolean,
  ): void {
    const values = part === null ? this.variables.get(text.slice(1))?.slice(0, 1) : this.expandParameter(part);
    if (values === undefined || values.length === 0) {
      const isEmptyList = part?.index !== undefined && values !== undefined;
      if (!isEmptyList) {
        fields.append(unknown(text));
      }

      return;
    }

    if (!this.spend(values.length + values[0].text.length)) {
      fields.append(unknown(text));
      return;
    }

    values.forEach((value, index) => {
      if (index > 0) {
        fields.appendSeparator();
      }
      if (isQuoted) fields.append(value);
      else fields.appendUnquoted(value);
    });
  }

  /**
   * The values of a `${…}` reference, or undefined when they cannot be known.
   */
  private expandParameter(part: ParameterExpansionPart): Fragment[] | undefined {
    const { operation } = part;
    const name = part.prefix === '!' ? this.indirectName(part) : part.parameter;
    if (name === null) return undefined;

    const variable = this.variables.get(name);
    const isList = part.index?.text === '@' || part.index?.text === '*';
    const selected = isList ? variable : this.selectElement(variable, part.index);
    if (part.prefix === '#') return selected && lengthOf(selected, isList);
    if (operation?.type === 'Default') return this.applyDefault(name, operation, selected);
    if (operation === undefined || selected === undefined) return selected;
    if (isList && operation.type === 'Slice') {
      const bounds = this.sliceBounds(operation, selected.length);
      return bounds ? selected.slice(...bounds) : undefined;
    }

    const results: Fragment[] = [];
    for (const { text, isKnown } of selected) {
      const result = isKnown ? this.applyOperation(text, operation) : null;
      if (result === null) return undefined;

      results.push(known(result));
    }

    return results;
  }

  private indirectName(part: ParameterExpansionPart): string | null {
    const [target] = this.variables.get(part.parameter) ?? [];
    return part.index === undefined && target?.isKnown && IDENTIFIER.test(target.text) ? target.text : null;
  }

  private selectElement(variable: ArrayElement[] | undefined, index: Word | undefined): Fragment[] | undefined {
    if (variable === undefined) return undefined;

    const position = index === undefined ? 0 : this.arrayIndex(index, variable.length);
    const element = position === null ? undefined : variable[position];
    return element && [element];
  }

  private applyDefault(
    name: string,
    { operator, operand }: ParameterDefaultOperation,
    selected: Fragment[] | undefined,
  ): Fragment[] | undefined {
    const isEmpty = selected?.every((value) => value.isKnown && value.text === '') ?? true;
    const isMissing = operator.startsWith(':') ? isEmpty : selected === undefined;
    if (operator.endsWith('?')) return isMissing ? undefined : selected;
    if (operator.endsWith('+')) return [isMissing ? known('') : this.expandValue(operand)];
    if (!isMissing) return selected;

    const fallback = this.expandValue(operand);
    if (operator.endsWith('=')) {
      this.variables.set(name, [{ ...fallback, offset: operand.pos }]);
    }

    return [fallback];
  }

  private applyOperation(text: string, operation: ParameterOperation): string | null {
    switch (operation.type) {
      case 'Remove': {
        const tokens = this.globTokens(operation.operand, text.length);
        if (tokens === null) return null;

        const strip = operation.operator.startsWith('#') ? stripPrefix : stripSuffix;
        return strip(text, tokens, operation.operator.length === 2);
      }

      case 'Replace': {
        const tokens = this.globTokens(operation.pattern, text.length * (text.length + 1));
        const replacement = this.expandValue(operation.replacement);
        // Bash 5.2 expands an unquoted `&` in the replacement to the matched text.
        if (tokens === null || !replacement.isKnown || replacement.text.includes('&')) return null;

        return replaceMatches(text, tokens, replacement.text, operation.operator);
      }

      case 'Slice': {
        const bounds = this.sliceBounds(operation, text.length);
        return bounds && text.slice(...bounds);
      }

      case 'CaseModification':
        return operation.operand?.text ? null : transformCase(text, operation.operator);
      case 'Transform':
        return transformText(text, operation.operand.text);
      default:
        return null;
    }
  }

  private sliceBounds(
    { offset, length }: Extract<ParameterOperation, { type: 'Slice' }>,
    total: number,
  ): [number, number] | null {
    // Bash reads `${name::3}` as offset 0.
    const start = offset.text.trim() === '' ? 0 : this.integerOf(offset);
    const count = length && this.integerOf(length);
    return start === null || count === null ? null : sliceBounds(total, start, count);
  }

  private integerOf(word: Word): number | null {
    const { text, isKnown } = this.expandValue(word);
    return isKnown && INTEGER.test(text) ? Number.parseInt(text, 10) : null;
  }

  /**
   * `stepsPerToken` is the worst-case cost of the match that follows.
   */
  private globTokens(word: Word, stepsPerToken: number): GlobToken[] | null {
    const tokens = word.parts === undefined ? literalTokens(word.value) : this.partTokens(word.parts, false);
    return tokens !== null && this.spend(tokens.length * stepsPerToken) ? tokens : null;
  }

  private partTokens(parts: readonly WordPart[], isQuoted: boolean): GlobToken[] | null {
    const tokens: GlobToken[] = [];
    for (const part of parts) {
      const added = this.tokensOf(part, isQuoted);
      if (added === null) return null;

      tokens.push(...added);
    }

    return tokens;
  }

  private tokensOf(part: WordPart, isQuoted: boolean): GlobToken[] | null {
    if (part.type === 'DoubleQuoted') return this.partTokens(part.parts, true);
    if (part.type === 'Glob') {
      if (part.kind === 'star') return ['star'];
      if (part.kind === 'question') return [anyChar];

      const token = bracketToken(part);
      return token && [token];
    }
    if (part.type === 'ExtendedGlob') return null;

    const { text, isKnown } = this.joinParts([part]);
    const isExpansion = part.type === 'SimpleExpansion' || part.type === 'ParameterExpansion';
    const holdsGlob = isExpansion && !isQuoted && /[*?[\\]/.test(text);
    return isKnown && !holdsGlob ? literalTokens(text) : null;
  }
}
