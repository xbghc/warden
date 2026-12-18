import { describe, expect, it } from 'vitest';
import { findTodos } from './todo.js';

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
