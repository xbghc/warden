import { extractPlanStepTitle } from './plan.js';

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

const todoPromptHeader = /^Propose edits that implement the (TODO|FIXME) comment at ([^\s:]+):\d+ and remove the comment:\r?\n\r?\n([^\r\n]+)/;

/** Formats the task prompt for implementing a TODO or FIXME comment at a file line. */
export function formatTodoPrompt(input: { marker: 'TODO' | 'FIXME'; relativePath: string; line: number; lineText: string; dirty?: boolean }): string {
  return `Propose edits that implement the ${input.marker} comment at ${input.relativePath}:${input.line + 1} and remove the comment:\n\n${input.lineText.trim()}${input.dirty ? '\n\n(The file has unsaved changes; read the saved file.)' : ''}`;
}

/** Derives a concise task title from a prompt, preserving clean TODO comment titles when submitted from the composer. */
export function deriveTaskTitle(rawPrompt: string): string {
  const prompt = rawPrompt.trim();
  const planStepTitle = extractPlanStepTitle(prompt);
  if (planStepTitle) return planStepTitle;
  const match = todoPromptHeader.exec(prompt);
  if (match) {
    const [, marker, relativePath, commentLine] = match;
    const parsed = findTodos(commentLine!)[0];
    return (parsed?.text || `${marker} in ${relativePath}`).slice(0, 120);
  }
  return prompt.replace(/\s+/g, ' ').slice(0, 200);
}
