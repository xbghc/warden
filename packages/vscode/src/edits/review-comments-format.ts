export interface ReviewCommentInput {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  side: 'current' | 'proposed';
  snippet?: string;
  body: string;
}

const MAX_SNIPPET_LINES = 12;
const MAX_LINE_CHARS = 300;

/** Quotes the commented 1-based line range so feedback stays unambiguous even if line numbers shift. */
export function extractCommentSnippet(text: string, startLine: number, endLine: number, maxLines = MAX_SNIPPET_LINES): string {
  if (!text) return '';
  const lines = text.split(/\r?\n/);
  const from = Math.max(1, Math.min(startLine, lines.length));
  const to = Math.max(from, Math.min(endLine, lines.length));
  const count = to - from + 1;
  const shown = Math.min(count, maxLines);
  const out: string[] = [];
  for (let i = 0; i < shown; i++) {
    const lineNumber = from + i;
    const raw = lines[lineNumber - 1] ?? '';
    const clipped = raw.length > MAX_LINE_CHARS ? `${raw.slice(0, MAX_LINE_CHARS)}…` : raw;
    out.push(`> ${lineNumber} | ${clipped}`);
  }
  if (count > shown) out.push(`> … (${count - shown} more lines)`);
  return out.join('\n');
}

function formatLocation(comment: ReviewCommentInput): string {
  const range = comment.endLine > comment.startLine ? `${comment.startLine}-${comment.endLine}` : `${comment.startLine}`;
  return `${comment.path}:${range} (${comment.side} file)`;
}

export function formatReviewComments(comments: readonly ReviewCommentInput[]): string {
  const valid = comments.filter((item) => item.body.trim().length > 0);
  if (valid.length === 0) throw new Error('Enter a review comment first.');
  if (valid.length === 1) {
    const only = valid[0]!;
    return `Inline review comment on ${formatLocation(only)}:\n${only.snippet ? `${only.snippet}\n` : ''}Comment: ${only.body.trim()}`;
  }
  return `Inline review comments:\n\n${valid
    .map((item, index) => `${index + 1}. ${formatLocation(item)}\n${item.snippet ? `${item.snippet}\n` : ''}Comment: ${item.body.trim()}`)
    .join('\n\n')}`;
}
