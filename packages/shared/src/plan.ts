/**
 * Reads the steps of a plan from a D2 file. The user writes the plan; Warden only reads it.
 *
 * D2 has no reader that a small npm CLI could carry: the official package is the whole compiler
 * as WebAssembly, and the `d2` executable need not be installed. Warden needs only the shapes,
 * the arrows between them and the lines they stand on, so this file parses that part of the
 * language and skips the rest (styles, variables, globs). Of a class it reads the shape it gives.
 */

export interface PlanGroup {
  label: string;
  details?: string;
}

export interface PlanStep {
  /** The shape's full D2 key, such as `refresh` or `"phase one".refresh`. */
  id: string;
  /** The words in the box, on one line. */
  label: string;
  /** The shape's tooltip: what the picture leaves out and the agent is told. */
  details?: string;
  /** The user gave the shape, or a container around it, the class `done`. */
  done: boolean;
  /** The containers around the step, outermost first. */
  groups: PlanGroup[];
  /** Zero-based line that introduces the step. */
  line: number;
  /** Zero-based first and last lines of every statement about the step. */
  ranges: [number, number][];
  /** IDs of the steps whose arrows lead here, in file order. */
  after: string[];
}

/**
 * Words that D2 draws without a box, as it does a Markdown block. The user explains the plan with
 * them; they are not work.
 */
export interface PlanNote {
  id: string;
  text: string;
  /** Zero-based. */
  line: number;
  /** IDs of the steps the note is about; absent when it is about the whole plan. */
  steps?: string[];
}

export interface PlanProblem {
  kind: 'syntax' | 'unsupported' | 'cycle';
  /** Zero-based. */
  line: number;
  message: string;
}

export interface Plan {
  /** In the order of the arrows; steps that no arrow separates keep their order in the file. */
  steps: PlanStep[];
  notes: PlanNote[];
  problems: PlanProblem[];
}

/** Two spellings of one step: D2 ignores the case of keys. */
export function samePlanStep(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The innermost step written at a zero-based line. */
export function planStepAt<T extends { ranges: [number, number][] }>(steps: readonly T[], line: number): T | undefined {
  let found: { step: T; size: number } | undefined;
  for (const step of steps) {
    for (const [first, last] of step.ranges) {
      if (line < first || line > last) continue;
      if (!found || last - first < found.size) found = { step, size: last - first };
    }
  }
  return found?.step;
}

interface Segment {
  text: string;
  quoted: boolean;
}

interface Edge {
  source: Segment[][];
  target: Segment[][];
  toSource: boolean;
  toTarget: boolean;
}

interface Scalar {
  text: string;
  block: boolean;
  quoted: boolean;
}

interface Statement {
  line: number;
  endLine: number;
  /** The key, or the scope of a connection written as `scope.(a -> b)`. */
  key?: Segment[];
  edges: Edge[];
  /** `(a -> b)[0]` names a connection that already exists. */
  index?: string;
  /** A property of that connection follows, as in `(a -> b)[0].style`. */
  edgeProperty?: boolean;
  filter?: boolean;
  scalar?: Scalar;
  /** The plain values of a list such as `[ui; done]`. */
  list?: string[];
  body?: Statement[];
}

const keywords = new Set(
  (
    'layout label shape icon constraint tooltip annotation link near width height direction elk-layer-constraint top left ' +
    'grid-map grid-rows grid-columns grid-gap vertical-gap horizontal-gap class vars style source-arrowhead target-arrowhead ' +
    'classes fill-pattern layers scenarios steps'
  ).split(' '),
);
const boards = new Set(['layers', 'scenarios', 'steps']);
/** Shapes without a box. A block of text such as `|md … |` is one of them unless it is given a shape. */
const noteShapes = new Set(['text', 'code', 'image']);
/** Shapes whose children are rows, not shapes. */
const rowShapes = new Set(['sql_table', 'class']);

const keyword = (segment: Segment | undefined) => {
  const name = segment && !segment.quoted ? segment.text.toLowerCase() : '';
  return keywords.has(name) ? name : undefined;
};
const isGlob = (segments: readonly Segment[]) => segments.some((segment) => !segment.quoted && segment.text.includes('*'));

class SyntaxProblem extends Error {}

const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);
const isOneOf = (chars: string, char: string | undefined) => char !== undefined && chars.includes(char);

class Reader {
  private at = 0;
  private lineNumber = 0;
  private depth = 0;
  private group = 0;
  readonly problems: PlanProblem[] = [];

  constructor(private readonly text: string) {}

  private next(): string | undefined {
    return this.text[this.at];
  }

  private peek(value: string) {
    return this.text.startsWith(value, this.at);
  }

  private take(count = 1): string {
    const taken = this.text.slice(this.at, this.at + count);
    for (const char of taken) if (char === '\n') this.lineNumber++;
    this.at += count;
    return taken;
  }

  private fail(message: string): never {
    throw new SyntaxProblem(message);
  }

  /** Skips blanks on this line, and a line break escaped with a backslash. */
  private blanks() {
    for (;;) {
      if (this.next() === '\\' && /^\\\r?\n/.test(this.text.slice(this.at, this.at + 3))) this.take(this.text.indexOf('\n', this.at) + 1 - this.at);
      else if (this.next() !== '\n' && isSpace(this.next())) this.take();
      else return;
    }
  }

  private skipLine() {
    while (this.next() !== undefined && this.next() !== '\n') this.take();
  }

  statements(nested = false): Statement[] {
    const found: Statement[] = [];
    const opened = this.lineNumber;
    if (nested && ++this.depth > 200) this.fail('The containers are nested too deeply.');
    for (;;) {
      while (isSpace(this.next()) || this.next() === ';') this.take();
      if (this.next() === undefined) {
        if (nested) this.problems.push({ kind: 'syntax', line: opened, message: 'This "{" is never closed.' });
        break;
      }
      if (this.next() === '}') {
        this.take();
        if (nested) break;
        this.problems.push({ kind: 'syntax', line: this.lineNumber, message: 'There is no "{" for this "}".' });
        continue;
      }
      if (this.next() === '#') {
        this.skipLine();
        continue;
      }
      if (this.peek('"""')) {
        const end = this.text.indexOf('"""', this.at + 3);
        this.take((end < 0 ? this.text.length : end + 3) - this.at);
        continue;
      }
      const line = this.lineNumber;
      const { depth, group } = this;
      try {
        const statement = this.statement();
        if (statement) found.push(statement);
        this.blanks();
        if (this.next() !== undefined && !isOneOf('\n;}#', this.next())) this.fail('There is unexpected text at the end of this line.');
      } catch (error) {
        if (!(error instanceof SyntaxProblem)) throw error;
        // One broken line, as while the user is typing, must not hide the steps around it.
        this.problems.push({ kind: 'syntax', line, message: error.message });
        this.depth = depth;
        this.group = group;
        this.skipLine();
      }
    }
    if (nested) this.depth--;
    return found;
  }

  private statement(): Statement | undefined {
    const line = this.lineNumber;
    if (this.peek('...')) {
      this.importOrSpread(line);
      return undefined;
    }
    const statement: Statement = { line, endLine: line, edges: [] };
    if (this.peek('!&') || this.next() === '&') {
      statement.filter = true;
      this.take(this.next() === '!' ? 2 : 1);
    }
    let endpoints = this.next() === '[' ? this.endpointList() : undefined;
    if (!endpoints) {
      const key = this.keyPath();
      this.blanks();
      if (this.next() === '(') {
        this.connectionGroup(statement, key);
        this.value(statement);
        statement.endLine = this.lineNumber;
        return statement;
      }
      if (key.length === 0) this.fail('Expected the name of a shape.');
      endpoints = [key];
    }
    if (this.startsArrow()) statement.edges = this.connections(endpoints);
    else if (endpoints.length === 1) statement.key = endpoints[0]!;
    else this.fail('A list of shapes needs an arrow.');
    this.value(statement);
    statement.endLine = this.lineNumber;
    return statement;
  }

  /** `scope.(a -> b)`, optionally followed by an index and a property. */
  private connectionGroup(statement: Statement, scope: Segment[]) {
    this.take();
    this.group++;
    statement.edges = this.connections([this.keyPath()]);
    this.group--;
    this.blanks();
    if (this.next() !== ')') this.fail('A "(" is never closed.');
    this.take();
    if (scope.length > 0) statement.key = scope;
    if (this.next() === '[') {
      const end = this.text.indexOf(']', this.at);
      if (end < 0 || this.text.slice(this.at, end).includes('\n')) this.fail('A "[" is never closed.');
      statement.index = this.take(end + 1 - this.at)
        .slice(1, -1)
        .trim();
    }
    if (this.next() === '.') {
      this.take();
      this.keyPath();
      statement.edgeProperty = true;
    }
    this.blanks();
    if (this.startsArrow()) this.fail('Warden does not read an arrow that starts at another arrow.');
  }

  private connections(first: Segment[][]): Edge[] {
    const edges: Edge[] = [];
    let source = first;
    while (this.startsArrow()) {
      const toSource = this.next() === '<';
      this.take();
      let toTarget = false;
      let dashes = toSource ? 2 : 1;
      for (;;) {
        this.blanksInArrow();
        if (this.next() === '-') dashes++;
        else if (this.next() === '>' || this.next() === '*') toTarget = true;
        else break;
        this.take();
        if (toTarget) break;
      }
      if (dashes < 2 && !toTarget) this.fail('Expected an arrow such as "->".');
      this.blanks();
      const target = this.next() === '[' ? this.endpointList() : [this.keyPath()];
      if (!target || target.some((path) => path.length === 0)) this.fail('This arrow leads nowhere.');
      if (source.some((path) => path.length === 0)) this.fail('This arrow starts nowhere.');
      edges.push({ source, target, toSource, toTarget });
      source = target;
      this.blanks();
      if (this.next() === '(') this.fail('Warden does not read an arrow that ends at another arrow.');
    }
    if (edges.length === 0) this.fail('Expected an arrow such as "->".');
    return edges;
  }

  private blanksInArrow() {
    if (this.next() === '\\') this.blanks();
  }

  private startsArrow(): boolean {
    const following = this.text[this.at + 1];
    if (this.next() === '-') return following === '-' || following === '>' || following === '*';
    return this.next() === '<' && this.startsLeftArrow(true);
  }

  /** D2 also reads a bare `a < b` as an arrow. */
  private startsLeftArrow(hasSource: boolean): boolean {
    const following = this.text[this.at + 1];
    if (isOneOf('->*', following)) return true;
    if (!hasSource) return false;
    const rest = /[^\S\n]*(.?)/.exec(this.text.slice(this.at + 1, this.at + 200))?.[1];
    return Boolean(rest) && !'\n;#{}:.(@'.includes(rest!);
  }

  /** `[a; b]` as one end of an arrow; undefined when the bracket belongs to a name. */
  private endpointList(): Segment[][] | undefined {
    const start = { at: this.at, line: this.lineNumber };
    this.take();
    const found: Segment[][] = [];
    for (;;) {
      while (isSpace(this.next()) || this.next() === ';') this.take();
      if (this.next() === ']') {
        this.take();
        this.blanks();
        return found;
      }
      const path = this.next() === undefined ? [] : this.keyPath(true);
      if (path.length === 0) {
        this.at = start.at;
        this.lineNumber = start.line;
        this.fail('A "[" is never closed.');
      }
      found.push(path);
    }
  }

  private keyPath(inList = false): Segment[] {
    const path: Segment[] = [];
    for (;;) {
      this.blanks();
      const segment = this.keySegment(inList);
      if (!segment) {
        if (path.length > 0 && this.next() !== '(') this.fail('Expected a name after ".".');
        return path;
      }
      path.push(segment);
      this.blanks();
      if (this.next() !== '.') return path;
      this.take();
    }
  }

  private keySegment(inList: boolean): Segment | undefined {
    if (this.next() === '"' || this.next() === "'") return { text: this.quoted(), quoted: true };
    if (this.next() === '(') return undefined;
    let text = '';
    for (;;) {
      const char = this.next();
      if (char === undefined || '\n;{}#:.'.includes(char)) break;
      if (inList && char === ']') break;
      if (char === ')' && this.group > 0) break;
      if (char === '-' && this.startsArrow()) break;
      if (char === '<' && this.startsLeftArrow(text.trim() !== '')) break;
      if (char === '\\') {
        text += this.escape();
        continue;
      }
      text += this.take();
    }
    text = text.trim();
    return text ? { text, quoted: false } : undefined;
  }

  private escape(): string {
    this.take();
    if (this.next() === undefined) this.fail('There is nothing after this "\\".');
    if (this.next() === '\n' || this.peek('\r\n')) {
      this.take(this.next() === '\n' ? 1 : 2);
      this.blanks();
      return '';
    }
    const char = this.take();
    return { n: '\n', t: '\t', r: '\r' }[char] ?? char;
  }

  private quoted(): string {
    const quote = this.take();
    let text = '';
    for (;;) {
      if (this.next() === undefined || this.next() === '\n') this.fail(`A ${quote} is never closed.`);
      if (this.next() === quote) {
        this.take();
        // A single quote is written twice inside single quotes.
        if (quote === "'" && this.next() === "'") {
          text += this.take();
          continue;
        }
        return text;
      }
      if (quote === '"' && this.next() === '\\') text += this.escape();
      else text += this.take();
    }
  }

  /** `|md … |`, with any punctuation between the bars, such as `|`md … `|`. */
  private block(): string {
    const [open, fence = ''] = /^\|([^\s\p{L}\p{N}_]*)[^\s]*/u.exec(this.text.slice(this.at, this.at + 200))!;
    this.take(open.length);
    const end = this.text.indexOf(`${fence}|`, this.at);
    if (end < 0) this.fail(`This text block is never closed with "${fence}|".`);
    const lines = this.take(end - this.at)
      .replace(/\r\n/g, '\n')
      .split('\n');
    this.take(fence.length + 1);
    const first = lines.shift()!.trim();
    const indents = lines.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)![0].length);
    const indent = indents.length > 0 ? Math.min(...indents) : 0;
    return [first, ...lines.map((line) => line.slice(indent).trimEnd())].join('\n').trim();
  }

  private value(statement: Statement) {
    this.blanks();
    if (this.next() === ':') {
      this.take();
      this.blanks();
      const char = this.next();
      if (char === undefined || '\n;}'.includes(char)) this.fail('There is nothing after this ":".');
      if (char === '@') {
        this.unsupportedImport(this.lineNumber);
        this.skipUnquoted();
      } else if (char === '[') statement.list = this.list();
      else if (char === '|') statement.scalar = { text: this.block(), block: true, quoted: true };
      else if (char === '"' || char === "'") statement.scalar = { text: this.quoted(), block: false, quoted: true };
      else if (char !== '{') statement.scalar = { text: this.unquotedValue(), block: false, quoted: false };
      this.blanks();
    }
    if (this.next() === '{') {
      this.take();
      statement.body = this.statements(true);
    }
  }

  private unquotedValue(): string {
    let text = '';
    for (;;) {
      const char = this.next();
      if (char === undefined || '\n;{}'.includes(char)) break;
      // A value such as #ff0000 may start with a hash; later in the line it starts a comment.
      if (char === '#' && (text !== '' || /^#([\s#;{}]|$)/.test(this.text.slice(this.at, this.at + 2)))) break;
      if (this.peek('${')) {
        const end = this.text.indexOf('}', this.at);
        if (end < 0) this.fail('A "${" is never closed.');
        text += this.take(end + 1 - this.at);
      } else if (char === '\\') text += this.escape();
      else text += this.take();
    }
    return text.trim();
  }

  private skipUnquoted() {
    while (this.next() !== undefined && !isOneOf('\n;{}', this.next())) {
      if (this.next() === '"' || this.next() === "'") this.quoted();
      else this.take();
    }
  }

  private list(): string[] {
    const values: string[] = [];
    let text = '';
    let open = 0;
    do {
      const char = this.next();
      if (char === undefined) this.fail('A "[" is never closed.');
      if (char === '"' || char === "'") text += this.quoted();
      else if (char === '|') text += this.block();
      else if (isOneOf('[];\n', char)) {
        if (char === '[') open++;
        else if (char === ']') open--;
        if (text.trim()) values.push(text.trim());
        text = '';
        this.take();
      } else text += this.take();
    } while (open > 0);
    return values;
  }

  private importOrSpread(line: number) {
    if (this.text[this.at + 3] === '@') this.unsupportedImport(line);
    this.take(3);
    if (this.peek('${')) {
      const end = this.text.indexOf('}', this.at);
      if (end < 0) this.fail('A "${" is never closed.');
      this.take(end + 1 - this.at);
    } else this.skipUnquoted();
  }

  private unsupportedImport(line: number) {
    this.problems.push({ kind: 'unsupported', line, message: 'Warden does not read imported files. Steps written there are missing here.' });
  }
}

interface Shape {
  path: string[];
  name: string;
  line: number;
  /** Introduced by a statement of its own, not only named by an arrow. */
  declared: boolean;
  ranges: [number, number][];
  label?: Scalar;
  tooltip?: string;
  shape?: string;
  /** In lower case, as D2 ignores the case of a class. */
  classes: string[];
}

interface Arrow {
  from: string;
  to: string;
  /** What the user wrote, for `(a -> b)[0]: null`. */
  source: string;
  target: string;
  directed: boolean;
}

const pathKey = (path: readonly string[]) => JSON.stringify(path.map((name) => name.toLowerCase()));
const isUnder = (path: readonly string[], parent: readonly string[]) =>
  path.length > parent.length && parent.every((name, index) => name.toLowerCase() === path[index]!.toLowerCase());

/** Spells a key as D2 does, so that the ID can be typed back and found in the exported picture. */
function formatKey(name: string): string {
  const special = /[:.#;{}[\]()<>*&@'"|\\\n]|--|-$/.test(name) || name !== name.trim() || name === '';
  if (!special) return name;
  if (name.includes('"') && !name.includes('\n')) return `'${name.replace(/'/g, "''")}'`;
  return `"${name.replace(/["\\]/g, '\\$&').replace(/\n/g, '\\n')}"`;
}

/** D2 finds no class for a quoted value outside a list, so neither the look nor `done` applies then. */
const classNames = ({ scalar, list }: Statement) => (list ?? (scalar && !scalar.quoted ? [scalar.text] : [])).map((name) => name.toLowerCase());
const isNull = (scalar: Scalar | undefined) => scalar !== undefined && !scalar.quoted && /^null$/i.test(scalar.text);
const marksDone = (statement: Statement): boolean =>
  (keyword(statement.key?.at(-1)) === 'class' && classNames(statement).includes('done')) ||
  Boolean(statement.body?.some((inner) => inner.edges.length === 0 && marksDone(inner)));

class Board {
  private readonly shapes = new Map<string, Shape>();
  private arrows: Arrow[] = [];
  /** The shape that each class of the user's gives. */
  private readonly classShapes = new Map<string, string>();

  constructor(private readonly problems: PlanProblem[]) {}

  run(statements: readonly Statement[], scope: readonly string[] = []) {
    for (const statement of statements) this.apply(statement, scope);
  }

  private apply(statement: Statement, scope: readonly string[]) {
    if (statement.filter) return;
    if (statement.edges.length > 0) {
      this.connect(statement, scope);
      return;
    }
    const key = statement.key!;
    // A pattern styles shapes that exist; it introduces none.
    if (isGlob(key)) {
      if (marksDone(statement)) {
        this.problems.push({ kind: 'unsupported', line: statement.line, message: 'Warden does not read a "done" set by a pattern ("*"). Mark each step.' });
      }
      return;
    }
    const at = key.findIndex((segment) => keyword(segment) !== undefined);
    if (at === 0 || (at < 0 && key.length === 0)) {
      const name = keyword(key[0])!;
      if (scope.length === 0 && boards.has(name)) {
        this.problems.push({
          kind: 'unsupported',
          line: statement.line,
          message: `"${name}" starts further boards in D2. Warden reads the first board only.`,
        });
      }
      if (scope.length > 0) this.property(scope, key, statement);
      else if (name === 'classes') this.defineClasses(key.slice(1), statement);
      return;
    }
    const path = this.resolve(at < 0 ? key : key.slice(0, at), scope);
    if (path.length === 0) return;
    const scalar = statement.scalar;
    if (at < 0 && scalar && !scalar.quoted && /^(null|suspend)$/i.test(scalar.text)) {
      this.remove(path);
      return;
    }
    const shape = this.ensure(path, statement.line);
    if (!shape.declared) {
      shape.declared = true;
      shape.line = statement.line;
      shape.ranges = [];
    }
    shape.ranges.push([statement.line, statement.endLine]);
    if (at >= 0) {
      this.property(path, key.slice(at), statement);
      return;
    }
    if (scalar) shape.label = scalar;
    if (statement.body) this.run(statement.body, path);
  }

  /** `classes: {ui: {shape: oval}}`, or any of it written as a key such as `classes.ui.shape`. */
  private defineClasses(key: readonly Segment[], statement: Statement) {
    const name = key[0]?.text.toLowerCase();
    if (name === undefined && isNull(statement.scalar)) this.classShapes.clear();
    else if (key.length === 1 && isNull(statement.scalar)) this.classShapes.delete(name!);
    else if (key.length === 2 && keyword(key[1]) === 'shape' && statement.scalar) {
      if (isNull(statement.scalar)) this.classShapes.delete(name!);
      else this.classShapes.set(name!, statement.scalar.text.toLowerCase());
    }
    for (const inner of statement.body ?? []) if (inner.key && inner.edges.length === 0) this.defineClasses([...key, ...inner.key], inner);
  }

  private property(path: readonly string[], key: readonly Segment[], statement: Statement) {
    const shape = this.ensure(path, statement.line);
    const name = keyword(key[0]);
    const { scalar } = statement;
    if (key.length !== 1) return;
    // As in D2, the last `class` of a shape replaces the ones before it.
    if (name === 'class') shape.classes = classNames(statement);
    if (!scalar) return;
    if (name === 'label') shape.label = scalar;
    else if (name === 'tooltip') shape.tooltip = scalar.text;
    else if (name === 'shape') shape.shape = scalar.text.toLowerCase();
  }

  private resolve(key: readonly Segment[], scope: readonly string[]): string[] {
    const path = [...scope];
    let leading = true;
    for (const segment of key) {
      // `_` is the container around the current one.
      if (leading && !segment.quoted && segment.text === '_') {
        path.pop();
        continue;
      }
      leading = false;
      path.push(segment.text);
    }
    return path;
  }

  private ensure(path: readonly string[], line: number): Shape {
    let shape: Shape | undefined;
    let known: string[] = [];
    for (const name of path) {
      const key = pathKey([...known, name]);
      shape = this.shapes.get(key);
      if (!shape) {
        shape = { path: [...known, name], name, line, declared: false, ranges: [[line, line]], classes: [] };
        this.shapes.set(key, shape);
      }
      known = shape.path;
    }
    return shape!;
  }

  private remove(path: readonly string[]) {
    const gone = [...this.shapes].filter(([key, shape]) => key === pathKey(path) || isUnder(shape.path, path)).map(([key]) => key);
    for (const key of gone) this.shapes.delete(key);
    this.arrows = this.arrows.filter((arrow) => !gone.includes(arrow.from) && !gone.includes(arrow.to));
  }

  private connect(statement: Statement, outer: readonly string[]) {
    const scope = statement.key ? this.resolve(statement.key, outer) : outer;
    const deletes = statement.scalar && !statement.scalar.quoted && /^(null|suspend)$/i.test(statement.scalar.text);
    for (const edge of statement.edges) {
      if (edge.source.some(isGlob) || edge.target.some(isGlob)) {
        if (statement.index === undefined)
          this.problems.push({ kind: 'unsupported', line: statement.line, message: 'Warden does not read arrows between patterns ("*"). Name both steps.' });
        continue;
      }
      for (const sourceKey of edge.source) {
        for (const targetKey of edge.target) {
          const source = this.resolve(sourceKey, scope);
          const target = this.resolve(targetKey, scope);
          if (statement.index !== undefined) {
            if (deletes && !statement.edgeProperty) this.disconnect(pathKey(source), pathKey(target), statement.index);
            continue;
          }
          if (source.length === 0 || target.length === 0) continue;
          const from = pathKey(this.ensure(source, statement.line).path);
          const to = pathKey(this.ensure(target, statement.line).path);
          const written = { source: from, target: to };
          if (edge.toTarget) this.arrows.push({ from, to, directed: true, ...written });
          if (edge.toSource) this.arrows.push({ from: to, to: from, directed: true, ...written });
          if (!edge.toTarget && !edge.toSource) this.arrows.push({ from, to, directed: false, ...written });
        }
      }
    }
  }

  private disconnect(source: string, target: string, index: string) {
    let seen = -1;
    let previous: Arrow | undefined;
    this.arrows = this.arrows.filter((arrow) => {
      if (arrow.source !== source || arrow.target !== target) return true;
      // The two directions of `a <-> b` are one connection.
      const second = previous?.from === arrow.to && previous.to === arrow.from && arrow.directed;
      if (!second) seen++;
      previous = second ? undefined : arrow;
      return index !== '*' && Number(index) !== seen;
    });
  }

  /** What D2 draws the shape as: its own `shape`, else the one of its last class that has any. */
  private form(shape: Shape): string {
    const ofClass = shape.classes
      .map((name) => this.classShapes.get(name))
      .reverse()
      .find((form) => form !== undefined);
    return shape.shape ?? ofClass ?? (shape.label?.block ? 'text' : 'rectangle');
  }

  read(): { steps: PlanStep[]; notes: PlanNote[] } {
    const lineage = (shape: Shape) => shape.path.map((_, depth) => this.shapes.get(pathKey(shape.path.slice(0, depth + 1)))!);
    const all = [...this.shapes.values()].filter(
      (shape) =>
        !lineage(shape)
          .slice(0, -1)
          .some((row) => rowShapes.has(this.form(row))),
    );
    const parents = new Set(all.map((shape) => pathKey(shape.path.slice(0, -1))));
    const leaves = all.filter((shape) => !parents.has(pathKey(shape.path))).sort((a, b) => a.line - b.line);
    const isNote = (shape: Shape) => noteShapes.has(this.form(shape));

    const steps = new Map<string, PlanStep>();
    for (const shape of leaves.filter((leaf) => !isNote(leaf))) {
      const groups = lineage(shape).slice(0, -1);
      steps.set(pathKey(shape.path), {
        id: shape.path.map(formatKey).join('.'),
        label: words(shape),
        ...(shape.tooltip ? { details: shape.tooltip } : {}),
        done: lineage(shape).some((row) => row.classes.includes('done')),
        groups: groups.map((group) => ({ label: words(group), ...(group.tooltip ? { details: group.tooltip } : {}) })),
        line: shape.line,
        ranges: shape.ranges,
        after: [],
      });
    }
    const notes = new Map(leaves.filter(isNote).map((shape) => [pathKey(shape.path), shape]));
    const stepsUnder = (path: readonly string[]) => leaves.filter((leaf) => isUnder(leaf.path, path) && !isNote(leaf)).map((leaf) => pathKey(leaf.path));

    // An arrow at a container stands for every step in it, or for its notes when it holds nothing else.
    const inside = (key: string): string[] => {
      const shape = this.shapes.get(key);
      if (!shape || steps.has(key) || notes.has(key)) return shape ? [key] : [];
      const under = stepsUnder(shape.path);
      return under.length > 0 ? under : leaves.filter((leaf) => isUnder(leaf.path, shape.path)).map((leaf) => pathKey(leaf.path));
    };
    const before = new Map<string, Set<string>>();
    const beside = new Map<string, Set<string>>();
    const link = (links: Map<string, Set<string>>, key: string, other: string) => links.set(key, (links.get(key) ?? new Set()).add(other));
    for (const arrow of this.arrows) {
      for (const to of inside(arrow.to)) {
        for (const from of inside(arrow.from)) {
          if (arrow.directed) link(before, to, from);
          link(beside, to, from);
          link(beside, from, to);
        }
      }
    }

    /** The steps met by following the links, walking on through notes only. */
    const reach = (links: Map<string, Set<string>>, start: string, follow = (_from: string, _to: string) => true) => {
      const seen = new Set<string>();
      const walk = (key: string) => {
        for (const other of links.get(key) ?? []) {
          if (seen.has(other) || !follow(key, other)) continue;
          seen.add(other);
          if (notes.has(other)) walk(other);
        }
      };
      walk(start);
      return [...steps].filter(([key]) => seen.has(key)).map(([, step]) => step.id);
    };
    // A note on the way from one step to the next leaves their order as it is. An arrow with two heads
    // at a note only ties the note to the step.
    const orders = (key: string, other: string) => !((notes.has(key) || notes.has(other)) && before.get(other)?.has(key));
    for (const [key, step] of steps) step.after = reach(before, key, orders).filter((id) => id !== step.id || before.get(key)!.has(key));

    /** Without an arrow, a note is about the innermost container around it that has steps, or about the whole plan. */
    const surrounding = (shape: Shape) => {
      for (let depth = shape.path.length - 1; depth > 0; depth--) {
        const under = stepsUnder(shape.path.slice(0, depth));
        if (under.length > 0) return under.map((key) => steps.get(key)!.id);
      }
      return undefined;
    };
    const written: PlanNote[] = [];
    for (const [key, shape] of notes) {
      // A picture without a label has nothing to say.
      if (!shape.label && this.form(shape) === 'image') continue;
      const tied = reach(beside, key);
      const about = tied.length > 0 ? tied : surrounding(shape);
      const text = [shape.label?.text ?? shape.name, shape.tooltip].filter(Boolean).join('\n\n');
      written.push({ id: shape.path.map(formatKey).join('.'), text, line: shape.line, ...(about ? { steps: about } : {}) });
    }
    return { steps: [...steps.values()], notes: written };
  }
}

function words(shape: Shape): string {
  const text = shape.label?.text ?? shape.name;
  // A Markdown label is named by its first line of text.
  const line = shape.label?.block ? (text.split('\n').find((row) => row.trim()) ?? '').replace(/^[#>*\-\s]+/, '') : text;
  return line.replace(/\s+/g, ' ').trim() || shape.name;
}

/** Puts every step after the steps its arrows come from, and names the arrows that make that impossible. */
function inOrder(steps: readonly PlanStep[], problems: PlanProblem[]): PlanStep[] {
  const rest = [...steps];
  const placed = new Set<string>();
  const ordered: PlanStep[] = [];
  const place = (step: PlanStep) => {
    rest.splice(rest.indexOf(step), 1);
    ordered.push(step);
    placed.add(step.id);
  };
  while (rest.length > 0) {
    const free = rest.find((step) => step.after.every((id) => placed.has(id)));
    if (free) {
      place(free);
      continue;
    }
    // Every remaining step comes after another one, so walking back must meet a step twice.
    const trail: PlanStep[] = [];
    let step = rest[0]!;
    while (!trail.includes(step)) {
      trail.push(step);
      step = rest.find((row) => step.after.includes(row.id))!;
    }
    const circle = trail.slice(trail.indexOf(step)).reverse();
    const first = circle.reduce((best, row) => (rest.indexOf(row) < rest.indexOf(best) ? row : best));
    const from = circle.indexOf(first);
    const round = [...circle.slice(from), ...circle.slice(0, from)];
    problems.push({ kind: 'cycle', line: first.line, message: `These arrows form a circle: ${[...round, first].map((row) => row.id).join(' -> ')}.` });
    for (const row of round) place(row);
  }
  return ordered;
}

export function parsePlan(text: string): Plan {
  const reader = new Reader(text.replace(/^\uFEFF/, ''));
  const board = new Board(reader.problems);
  board.run(reader.statements());
  const { steps, notes } = board.read();
  const ordered = inOrder(steps, reader.problems);
  return { steps: ordered, notes, problems: reader.problems.sort((a, b) => a.line - b.line) };
}
