import { describe, expect, it } from 'vitest';
import { parsePlan, planStepAt } from './plan.js';

const ids = (text: string) => parsePlan(text).steps.map((step) => step.id);
const after = (text: string) => Object.fromEntries(parsePlan(text).steps.map((step) => [step.id, step.after]));
const messages = (text: string) => parsePlan(text).problems.map((problem) => `${problem.kind} ${problem.line + 1}: ${problem.message}`);

const login = `# 登录改造
direction: down
test: 补测试
token: 抽出 token 校验
refresh: 自动刷新 {
  tooltip: |md
    过期前 5 分钟换新 token，
      失败就退回登录页……
  |
}
migrate: 旧接口迁移

token -> refresh -> test
token -> migrate -> test
`;

describe('parsePlan', () => {
  it('reads Chinese labels, tooltips and the order that the arrows give', () => {
    const { steps, problems } = parsePlan(login);
    expect(problems).toEqual([]);
    expect(steps.map((step) => [step.id, step.label, step.line])).toEqual([
      ['token', '抽出 token 校验', 3],
      ['refresh', '自动刷新', 4],
      ['migrate', '旧接口迁移', 10],
      ['test', '补测试', 2],
    ]);
    expect(steps[1]!.details).toBe('过期前 5 分钟换新 token，\n  失败就退回登录页……');
    expect(steps[3]!.after).toEqual(['refresh', 'migrate']);
  });

  it('keeps the ID when a label is reworded or a step moves', () => {
    const reworded = login.replace('旧接口迁移', '把旧接口迁走').replace('test: 补测试\n', '').concat('test: 补测试\n');
    expect(ids(reworded)).toEqual(['token', 'refresh', 'migrate', 'test']);
    expect(parsePlan(reworded).steps[2]!.label).toBe('把旧接口迁走');
  });

  it('reads every arrow D2 has', () => {
    expect(after('a <- b')).toEqual({ b: [], a: ['b'] });
    expect(after('a < b')).toEqual({ b: [], a: ['b'] });
    expect(after('a -- b')).toEqual({ a: [], b: [] });
    expect(after('a->b--->c')).toEqual({ a: [], b: ['a'], c: ['b'] });
    expect(after('[a; b] -> [c; d]: both')).toEqual({ a: [], b: [], c: ['a', 'b'], d: ['a', 'b'] });
    expect(after('x: {\n  a; b\n}\nx.(a -> b): then')).toEqual({ 'x.a': [], 'x.b': ['x.a'] });
    expect(after('a -> b\n(a -> b)[0].style.stroke: red')).toEqual({ a: [], b: ['a'] });
    expect(after('a -> b\n(a -> b)[0]: null')).toEqual({ a: [], b: [] });
    expect(after('a -> b\na -> b\n(a -> b)[1]: null')).toEqual({ a: [], b: ['a'] });
  });

  it('treats a container as all of its steps', () => {
    const text = '准备: {\n  tooltip: 先做这些\n  a; b\n}\n准备 -> c\nc -> 收尾\n收尾.d: 清理 {tooltip: 删掉}\n_x: {_.c -> e}';
    expect(after(text)).toEqual({ '准备.a': [], '准备.b': [], c: ['准备.a', '准备.b'], '收尾.d': ['c'], '_x.e': ['c'] });
    expect(parsePlan(text).steps[0]!.groups).toEqual([{ label: '准备', details: '先做这些' }]);
    expect(parsePlan(text).steps.find((step) => step.id === '收尾.d')).toMatchObject({ label: '清理', details: '删掉' });
  });

  it('leaves out what is not work', () => {
    const text = `title: 登录改造 {near: top-center; shape: text}
note: |md
  ## 说明
|
classes: {done: {style.fill: green}}
vars: {d2-config: {theme-id: 200}}
*.style.stroke: red
users: 建表 {
  shape: sql_table
  id: int
}
a: {class: done; icon: https://example.com/a.svg}
a.style.fill: "#fff"
gone: x
gone: null`;
    expect(ids(text)).toEqual(['users', 'a']);
  });

  it('tells a step from a note by its box', () => {
    const kinds = (text: string) => ({ steps: ids(text), notes: parsePlan(text).notes.map((note) => note.id) });
    expect(kinds('a: |md\n  hi\n|\nb: {label: |md\n  hi\n|}\nc: hi {shape: text}\nd: |ts\n  let x\n|\ne: hi {shape: image}')).toEqual({
      steps: [],
      notes: ['a', 'b', 'c', 'd', 'e'],
    });
    expect(kinds('a: |md\n  # 先想清楚\n|\na.shape: rectangle\nb: hi {near: top-center}\nc: |md\n  hi\n|\nc: hi')).toEqual({
      steps: ['a', 'b', 'c'],
      notes: [],
    });
    expect(parsePlan('a: |md\n  # 先想清楚\n| {shape: page}').steps[0]!.label).toBe('先想清楚');
    // A class gives a shape too, and the shape's own `shape` has the last word.
    const classes = 'classes: {Note: {shape: text}; box: {shape: rectangle}}\nclasses.gone.shape: text\nclasses.gone: null\n';
    expect(
      kinds(`${classes}a.class: note\nb.class: [box; note]\nc.class: [note; box]\nd: {class: note; shape: oval}\ne.class: gone\nf: |md\n  hi\n| {class: box}`),
    ).toEqual({
      steps: ['c', 'd', 'e', 'f'],
      notes: ['a', 'b'],
    });
    // An image without words has nothing to say.
    expect(kinds('logo.shape: image\na')).toEqual({ steps: ['a'], notes: [] });
  });

  it('gives each note to the steps it is about', () => {
    const about = (text: string) => Object.fromEntries(parsePlan(text).notes.map((note) => [note.id, note.steps]));
    const note = (name: string) => `${name}: |md\n  ${name}\n|\n`;
    expect(parsePlan('n: |md\n  # 范围\n\n  只改登录\n| {tooltip: 问过了}\na').notes).toEqual([{ id: 'n', text: '# 范围\n\n只改登录\n\n问过了', line: 0 }]);
    // An arrow in any direction ties a note to a step; at a container, to every step inside.
    expect(about(`${note('n')}a; b\nn -> a`)).toEqual({ n: ['a'] });
    expect(about(`${note('n')}a; b\nn -- a\nb -> n`)).toEqual({ n: ['a', 'b'] });
    expect(about(`${note('n')}g: {a; b; ${note('m')}}\nc\nn -> g`)).toEqual({ n: ['g.a', 'g.b'], 'g.m': ['g.a', 'g.b'] });
    // Without one, a note in a container is about that container, unless that holds only notes.
    expect(about(`g: {\n  a\n  ${note('n')}\n  in: {${note('m')}}\n}\nb\nonly: {${note('k')}}`)).toEqual({
      'g.n': ['g.a'],
      'g.in.m': ['g.a'],
      'only.k': undefined,
    });
    expect(about(`only: {${note('k')}}\na; b\nonly -> a`)).toEqual({ 'only.k': ['a'] });
    expect(about(`${note('n')}${note('m')}a; b\nn -> m -> a`)).toEqual({ n: ['a'], m: ['a'] });
  });

  it('keeps the order of the steps around a note', () => {
    const n = 'n: |md\n  说明\n|\n';
    expect(after(`${n}b; a\na -> n -> b`)).toEqual({ a: [], b: ['a'] });
    expect(after(`${n}a -> b\nn -> a; n -> b`)).toEqual({ a: [], b: ['a'] });
    expect(after(`${n}a -> b\na -> n; b -> n`)).toEqual({ a: [], b: ['a'] });
    expect(messages(`${n}a <-> n <-> b\na -> n -> a`)).toEqual([]);
    expect(after(`${n}g: {a; b; m: |md\n  x\n|}\nc -> g -> d`)).toEqual({ c: [], 'g.a': ['c'], 'g.b': ['c'], d: ['g.a', 'g.b'] });
  });

  it('spells keys as D2 does and ignores their case', () => {
    expect(ids('"v1.2": x\n"旧 接口"\na\\.b\n\'say "hi"\'\n"x->y"')).toEqual(['"v1.2"', '旧 接口', '"a.b"', '\'say "hi"\'', '"x->y"']);
    expect(parsePlan('Token -> b\ntoken: 校验').steps.map((step) => [step.id, step.label, step.line])).toEqual([
      ['Token', '校验', 1],
      ['b', 'b', 0],
    ]);
  });

  it('reads the class `done` wherever D2 does', () => {
    const done = (text: string) =>
      parsePlan(text)
        .steps.filter((step) => step.done)
        .map((step) => step.id);
    expect(
      done('a: 一 {class: done}\nb\nb.class: done\nc: {class: [ui; done]}\nd: {\n  class: [\n    ui\n    "Done"\n  ]\n}\ne: {class: ui}\nf: done'),
    ).toEqual(['a', 'b', 'c', 'd']);
    // The last class wins, and a class of another name or in quotes is not this one.
    expect(done('a: {class: done}\na.class: ui\nb: {class: done}\nb.class: null\nc.class: undone\nd.class: "done"\ne.class: ui done')).toEqual([]);
    expect(done('classes: {done: {style.fill: red}}\nclasses.done.style.bold: true\na -> b: {class: done}\n(a -> b)[0].class: done')).toEqual([]);
    // A finished container finishes its steps.
    expect(done('g: 收尾 {class: done; a; b: {c}}\nd')).toEqual(['g.a', 'g.b.c']);
    expect(done('a: 改名前 {class: done}')).toEqual(done('a: 改名后 {class: done}'));
    expect(messages('*.class: done\n*: {class: [ui; done]}\n*.class: ui')).toEqual(
      [1, 2].map((line) => `unsupported ${line}: Warden does not read a "done" set by a pattern ("*"). Mark each step.`),
    );
  });

  it('names a circle and still orders everything around it', () => {
    const { steps, problems } = parsePlan('start -> a -> b -> c -> a\nc -> end\nself -> self\nfree');
    expect(steps.map((step) => step.id)).toEqual(['start', 'free', 'a', 'b', 'c', 'end', 'self']);
    expect(problems.map((problem) => problem.message)).toEqual(['These arrows form a circle: a -> b -> c -> a.', 'These arrows form a circle: self -> self.']);
    expect(messages('a <-> b')).toEqual(['cycle 1: These arrows form a circle: a -> b -> a.']);
  });

  it('keeps the other steps when a line is broken', () => {
    const text = 'a: 一\nb: "never closed\nc -> \nd:\ne: 五 } \nf: x {\n  g: 七';
    expect(ids(text)).toEqual(['a', 'e', 'f.g']);
    expect(messages(text)).toEqual([
      'syntax 2: A " is never closed.',
      'syntax 3: This arrow leads nowhere.',
      'syntax 4: There is nothing after this ":".',
      'syntax 5: There is no "{" for this "}".',
      'syntax 6: This "{" is never closed.',
    ]);
    expect(messages('a: |md never closed')).toEqual(['syntax 1: This text block is never closed with "|".']);
    expect(messages('')).toEqual([]);
  });

  it('says what it does not read', () => {
    expect(messages('...@base\nx: @other\n* -> a\nlayers: {\n  more: {b}\n}')).toEqual([
      'unsupported 1: Warden does not read imported files. Steps written there are missing here.',
      'unsupported 2: Warden does not read imported files. Steps written there are missing here.',
      'unsupported 3: Warden does not read arrows between patterns ("*"). Name both steps.',
      'unsupported 4: "layers" starts further boards in D2. Warden reads the first board only.',
    ]);
  });

  it('reads Windows line ends, comments and text blocks with their own fences', () => {
    const text = '# a -> z\r\na: 一 # not this\r\n"""\r\nb -> c\r\n"""\r\nb: |`md\r\n  x | y\r\n`| {shape: rectangle}\r\nc: "#1; {二}"\r\n';
    expect(parsePlan(text).steps.map((step) => [step.id, step.label])).toEqual([
      ['a', '一'],
      ['b', 'x | y'],
      ['c', '#1; {二}'],
    ]);
    expect(parsePlan(text).problems).toEqual([]);
  });

  it('finds the step under the cursor', () => {
    const { steps } = parsePlan(login);
    expect(planStepAt(steps, 7)?.id).toBe('refresh');
    expect(planStepAt(steps, 10)?.id).toBe('migrate');
    expect(planStepAt(steps, 12)).toBeUndefined();
    const nested = parsePlan('p: {\n  a: x\n  b: y\n}\np.a.tooltip: later').steps;
    expect([0, 1, 2, 4].map((line) => planStepAt(nested, line)?.id)).toEqual([undefined, 'p.a', 'p.b', 'p.a']);
  });
});
