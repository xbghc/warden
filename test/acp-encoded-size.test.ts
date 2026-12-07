import { describe, expect, it } from 'vitest';
import { appendedJsonBytes, endsWithHighSurrogate } from '../packages/vscode/src/acp/encoded-size.js';

const bytes = (value: string) => Buffer.byteLength(JSON.stringify(value), 'utf8');

describe('appended JSON size', () => {
  it('adds up to the size of the whole string at every split', () => {
    const samples = [
      'plain',
      'line\n"quoted"\\ \t\u0000\u001f\u007f',
      'café 中文   ',
      '😀😀',
      // Lone and reversed surrogates stay escaped on their own.
      '\ud83d',
      '\ude00',
      '\ude00\ud83d',
      '\ud83d😀\ude00',
      '',
    ];
    const text = samples.join('') + samples.reverse().join('x');
    for (let first = 0; first <= text.length; first++) {
      for (const second of [first, first + 1, first + 2, text.length]) {
        if (second > text.length) continue;
        const [a, b, c] = [text.slice(0, first), text.slice(first, second), text.slice(second)];
        let total = bytes(a);
        let open = endsWithHighSurrogate(a);
        for (const piece of [b, c]) {
          total += appendedJsonBytes(open, piece);
          if (piece) open = endsWithHighSurrogate(piece);
        }
        expect(total, `${first}/${second}`).toBe(bytes(text));
      }
    }
  });
});
