import { describe, expect, it } from 'vitest';
import { deriveTaskTitle, findTodos, formatTodoPrompt } from './todo.js';

describe('findTodos', () => {
  it('finds markers behind the comment openers of common languages', () => {
    const text = [
      'const a = 1; // TODO: rename a',
      '# FIXME handle empty input',
      '/* TODO(alice): split this */',
      ' * TODO wrap the call',
      '<!-- TODO: add a caption -->',
      '-- TODO index this column',
    ].join('\n');
    expect(findTodos(text)).toEqual([
      { line: 0, marker: 'TODO', text: 'rename a' },
      { line: 1, marker: 'FIXME', text: 'handle empty input' },
      { line: 2, marker: 'TODO', text: 'split this' },
      { line: 3, marker: 'TODO', text: 'wrap the call' },
      { line: 4, marker: 'TODO', text: 'add a caption' },
      { line: 5, marker: 'TODO', text: 'index this column' },
    ]);
  });

  it('keeps a marker without words and reads CRLF files', () => {
    expect(findTodos('a\r\n// TODO\r\nb')).toEqual([{ line: 1, marker: 'TODO', text: '' }]);
  });

  it('ignores identifiers, strings and lower-case mentions', () => {
    const text = ['const TODO = 1;', 'label("TODO: later")', '// todo: not a marker', '// TODOS are listed elsewhere', 'a - TODO'].join('\n');
    expect(findTodos(text)).toEqual([]);
  });
});

describe('formatTodoPrompt and deriveTaskTitle', () => {
  it('formats clean and dirty TODO prompts and derives concise card titles when submitted from the composer', () => {
    const clean = formatTodoPrompt({
      marker: 'TODO',
      relativePath: 'src/greet.ts',
      line: 4,
      lineText: '  // TODO: greet by name  ',
    });
    expect(clean).toBe('Propose edits that implement the TODO comment at src/greet.ts:5 and remove the comment:\n\n// TODO: greet by name');
    expect(deriveTaskTitle(clean)).toBe('greet by name');
    expect(deriveTaskTitle(`${clean}\n\nKeep the function pure.`)).toBe('greet by name');

    const bare = formatTodoPrompt({
      marker: 'FIXME',
      relativePath: 'src/index.ts',
      line: 0,
      lineText: '// FIXME',
      dirty: true,
    });
    expect(bare).toContain('(The file has unsaved changes; read the saved file.)');
    expect(deriveTaskTitle(bare)).toBe('FIXME in src/index.ts');

    expect(deriveTaskTitle('  Refactor   retry\nbackoff  ')).toBe('Refactor retry backoff');
  });
});
