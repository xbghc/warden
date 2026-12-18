export interface TodoComment {
  /** Zero-based line of the marker. */
  line: number;
  marker: 'TODO' | 'FIXME';
  /** The words after the marker, without a closing comment delimiter; may be empty. */
  text: string;
}

// The marker must follow a comment opener, so identifiers and prose that mention TODO get no action.
const pattern = /(?:\/\/|#|\/\*|\*|<!--|--|;|%)\s*(TODO|FIXME)\b(?:\([^)]*\))?[:\s]*(.*)$/;

/** Finds TODO and FIXME comments by line, across the comment styles of common languages. */
export function findTodos(text: string): TodoComment[] {
  const found: TodoComment[] = [];
  const lines = text.split('\n');
  for (let line = 0; line < lines.length; line++) {
    const match = pattern.exec(lines[line]!);
    if (!match) continue;
    found.push({
      line,
      marker: match[1] as TodoComment['marker'],
      text: match[2]!.replace(/\s*(?:\*\/|-->)\s*$/, '').trim(),
    });
  }
  return found;
}
