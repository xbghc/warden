import { describe, expect, it } from 'vitest';
import { addEdit, addFile, editSummary, emptyEditList, parseEditList, planEdits, removeEdit, type EditList } from './edits.js';

const source = 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst b2 = 2;\n';
const edit = (list: EditList, oldText: string, newText: string) => addEdit(list, source, { path: 'src/a.ts', oldText, newText }).list;

describe('edit list', () => {
  it('numbers records and summarizes each with the first line of its original text', () => {
    let list = edit(emptyEditList(), 'const a = 1;\nconst b = 2;', 'const a = 10;');
    list = addFile(list, false, { path: 'src/new.ts', content: 'export {};\n' }).list;
    expect(editSummary(list)).toBe('#1 src/a.ts: const a = 1;\n#2 src/new.ts: (new file)');
    expect(editSummary(emptyEditList())).toBe('No edits.');
  });

  it('rejects original text that is missing, repeated, empty or unchanged', () => {
    const list = emptyEditList();
    expect(() => edit(list, 'const z', 'x')).toThrow(expect.objectContaining({ code: 'no_match' }));
    expect(() => edit(list, 'const', 'let')).toThrow(expect.objectContaining({ code: 'ambiguous_match' }));
    expect(() => addEdit(list, 'aaa', { path: 'a', oldText: 'aa', newText: 'b' })).toThrow(expect.objectContaining({ code: 'ambiguous_match' }));
    expect(() => edit(list, '', 'x')).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    expect(() => edit(list, 'const a = 1;', 'const a = 1;')).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    expect(() => addEdit(list, undefined, { path: 'a', oldText: 'x', newText: 'y' })).toThrow(expect.objectContaining({ code: 'file_not_found' }));
  });

  it('names the overlapping edit, and accepts adjacent edits and other files', () => {
    let list = edit(emptyEditList(), 'const b = 2;\nconst c', 'B');
    expect(() => edit(list, 'const c = 3;', 'C')).toThrow(expect.objectContaining({ code: 'overlap', message: expect.stringContaining('edit #1') }));
    list = edit(list, ' = 3;', ' = 4;');
    list = addEdit(list, 'const c = 3;', { path: 'src/other.ts', oldText: 'const c = 3;', newText: 'C' }).list;
    expect(list.records.map((row) => row.id)).toEqual([1, 2, 3]);
  });

  it('removes either kind of record and never reuses a number', () => {
    let list = edit(emptyEditList(), 'const a = 1;', 'A');
    list = addFile(list, false, { path: 'n.ts', content: '' }).list;
    list = removeEdit(removeEdit(list, 1), 2);
    expect(() => removeEdit(list, 1)).toThrow(expect.objectContaining({ code: 'unknown_edit' }));
    expect(edit(list, 'const a = 1;', 'A').records[0]!.id).toBe(3);
  });

  it('refuses a new file whose path exists or is already being created, and edits to an uncreated file', () => {
    const list = addFile(emptyEditList(), false, { path: 'n.ts', content: 'x' }).list;
    expect(() => addFile(list, false, { path: 'n.ts', content: 'y' })).toThrow(expect.objectContaining({ code: 'file_exists' }));
    expect(() => addFile(emptyEditList(), true, { path: 'n.ts', content: 'y' })).toThrow(expect.objectContaining({ code: 'file_exists' }));
    expect(() => addEdit(list, undefined, { path: 'n.ts', oldText: 'x', newText: 'y' })).toThrow(expect.objectContaining({ code: 'file_not_found' }));
  });

  it('applies every edit against the original text regardless of the order added', () => {
    let list = edit(emptyEditList(), 'const c = 3;', 'const c = 30;\nconst d = 4;');
    list = edit(list, 'const a = 1;', '');
    list = addFile(list, false, { path: 'n.ts', content: 'new\n' }).list;
    expect(planEdits(list, (path) => (path === 'src/a.ts' ? source : undefined))).toEqual({
      ok: true,
      writes: [
        { path: 'n.ts', content: 'new\n', create: true },
        { path: 'src/a.ts', content: '\nconst b = 2;\nconst c = 30;\nconst d = 4;\nconst b2 = 2;\n', create: false },
      ],
    });
  });

  it('still applies when the user changed unrelated text', () => {
    const list = edit(emptyEditList(), 'const c = 3;', 'const c = 30;');
    const plan = planEdits(list, () => `// header\n${source}`);
    expect(plan).toMatchObject({ ok: true, writes: [{ content: `// header\n${source.replace('c = 3', 'c = 30')}` }] });
  });

  it('applies nothing and reports every record that no longer matches', () => {
    let list = edit(emptyEditList(), 'const a = 1;', 'A');
    list = edit(list, 'const c = 3;', 'C');
    list = addFile(list, false, { path: 'n.ts', content: '' }).list;
    list = addEdit(list, 'gone', { path: 'gone.ts', oldText: 'gone', newText: 'x' }).list;
    const files: Record<string, string> = { 'src/a.ts': 'const a = 1;\nconst a = 1;\nconst c = 4;\n', 'n.ts': 'taken' };
    expect(planEdits(list, (path) => files[path])).toEqual({
      ok: false,
      failures: [
        { id: 1, reason: 'its original text now occurs more than once in src/a.ts' },
        { id: 2, reason: 'its original text is no longer in src/a.ts' },
        { id: 3, reason: 'n.ts now exists' },
        { id: 4, reason: 'gone.ts no longer exists' },
      ],
    });
  });

  it("fails edits that the user's changes made overlap", () => {
    let list = addEdit(emptyEditList(), 'ab--bc', { path: 'f', oldText: 'ab', newText: 'x' }).list;
    list = addEdit(list, 'ab--bc', { path: 'f', oldText: 'bc', newText: 'y' }).list;
    expect(planEdits(list, () => 'abc')).toEqual({ ok: false, failures: [{ id: 2, reason: 'it now overlaps edit #1 in f' }] });
  });

  it('rejects damaged saved lists', () => {
    const list = edit(emptyEditList(), 'const a = 1;', 'A');
    expect(parseEditList(JSON.parse(JSON.stringify(list)))).toEqual(list);
    for (const bad of [
      null,
      { ...list, schemaVersion: 2 },
      { ...list, nextId: 1 },
      { ...list, records: [{ id: 1, kind: 'edit', path: 'a' }] },
      { ...list, nextId: 3, records: [list.records[0], list.records[0]] },
    ])
      expect(() => parseEditList(bad)).toThrow('invalid');
  });
});
