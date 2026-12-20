import { describe, expect, it } from 'vitest';
import { extractCommentSnippet, formatReviewComments } from '../packages/vscode/src/edits/review-comments-format.js';

describe('inline diff review comment formatting', () => {
  it('quotes 1-based single-line and multi-line snippets and truncates long ranges', () => {
    const source = Array.from({ length: 20 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
    expect(extractCommentSnippet(source, 3, 3)).toBe('> 3 | const line3 = 3;');
    expect(extractCommentSnippet(source, 2, 4)).toBe(['> 2 | const line2 = 2;', '> 3 | const line3 = 3;', '> 4 | const line4 = 4;'].join('\n'));
    expect(extractCommentSnippet(source, 1, 15, 3)).toBe(
      ['> 1 | const line1 = 1;', '> 2 | const line2 = 2;', '> 3 | const line3 = 3;', '> … (12 more lines)'].join('\n'),
    );
    expect(extractCommentSnippet('', 1, 1)).toBe('');
  });

  it('formats a single inline diff comment with path, line range, side and snippet', () => {
    expect(
      formatReviewComments([
        {
          id: 'c-1',
          path: 'src/auth/token.ts',
          startLine: 10,
          endLine: 12,
          side: 'proposed',
          snippet: '> 10 | const token = parse(raw);\n> 11 | return token;',
          body: '  Guard against null tokens before returning.  ',
        },
      ]),
    ).toBe(
      [
        'Inline review comment on src/auth/token.ts:10-12 (proposed file):',
        '> 10 | const token = parse(raw);',
        '> 11 | return token;',
        'Comment: Guard against null tokens before returning.',
      ].join('\n'),
    );
  });

  it('coalesces multiple queued inline comments across proposed and current sides in order', () => {
    expect(
      formatReviewComments([
        {
          id: 'c-1',
          path: 'README.md',
          startLine: 4,
          endLine: 4,
          side: 'current',
          snippet: '> 4 | Old line',
          body: 'Keep backward-compatible flag.',
        },
        {
          id: 'c-2',
          path: 'notes/new.txt',
          startLine: 1,
          endLine: 1,
          side: 'proposed',
          snippet: '> 1 | Draft',
          body: 'Rename heading.',
        },
      ]),
    ).toBe(
      [
        'Inline review comments:',
        '',
        '1. README.md:4 (current file)',
        '> 4 | Old line',
        'Comment: Keep backward-compatible flag.',
        '',
        '2. notes/new.txt:1 (proposed file)',
        '> 1 | Draft',
        'Comment: Rename heading.',
      ].join('\n'),
    );
  });

  it('rejects empty comments', () => {
    expect(() =>
      formatReviewComments([
        {
          id: 'c-empty',
          path: 'README.md',
          startLine: 1,
          endLine: 1,
          side: 'proposed',
          body: '   ',
        },
      ]),
    ).toThrow(/Enter a review comment/);
  });
});
