import type { EditPreview, EditSubmission } from '@warden/engine';
import { formatPlanLabel, isPlanPath } from '@warden/shared';

export interface DiffFormatOptions {
  color?: boolean;
  contextLines?: number;
  branch?: string | null;
}

type DiffOp = { type: 'equal' | 'delete' | 'insert'; line: string; oldLine: number; newLine: number };

interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  ops: DiffOp[];
}

const MAX_MYERS_DISTANCE = 2_000;

/**
 * Lines with their terminator kept, so that a change of the terminator alone is a change of that
 * line, as in Git: a final newline added or removed, or CRLF turned into LF. Accepting writes
 * those bytes, so the review must not show such a file as unchanged.
 */
function splitLines(content: string): string[] {
  const parts = content.split('\n');
  const last = parts.pop()!;
  const lines = parts.map((line) => `${line}\n`);
  if (last !== '') lines.push(last);
  return lines;
}

/**
 * Myers O((N+M)D) line diff. The cap is on the edit distance D, not on the size of the files: a
 * long file with a few changes far apart diffs exactly, and only a file that differs in more than
 * MAX_MYERS_DISTANCE lines falls back to removing and adding its whole changed core.
 */
function computeLineOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return newLines.map((line, i) => ({ type: 'insert', line, oldLine: 0, newLine: i + 1 }));
  if (m === 0) return oldLines.map((line, i) => ({ type: 'delete', line, oldLine: i + 1, newLine: 0 }));

  // Trim shared prefix and suffix before running Myers on the changed core.
  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]) suffix++;

  const a = oldLines.slice(prefix, n - suffix);
  const b = newLines.slice(prefix, m - suffix);
  const an = a.length;
  const bm = b.length;

  const prefixOps: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    prefixOps.push({ type: 'equal', line: oldLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }
  const suffixOps: DiffOp[] = [];
  for (let i = 0; i < suffix; i++) {
    const oldIdx = n - suffix + i;
    const newIdx = m - suffix + i;
    suffixOps.push({ type: 'equal', line: oldLines[oldIdx]!, oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  if (an === 0 && bm === 0) return [...prefixOps, ...suffixOps];
  if (an === 0) {
    const inserts = b.map((line, i): DiffOp => ({ type: 'insert', line, oldLine: prefix, newLine: prefix + i + 1 }));
    return [...prefixOps, ...inserts, ...suffixOps];
  }
  if (bm === 0) {
    const deletes = a.map((line, i): DiffOp => ({ type: 'delete', line, oldLine: prefix + i + 1, newLine: prefix }));
    return [...prefixOps, ...deletes, ...suffixOps];
  }

  const maxD = Math.min(an + bm, MAX_MYERS_DISTANCE);
  const offset = maxD;
  let v = new Int32Array(2 * maxD + 1);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    const nextV = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < an && y < bm && a[x] === b[y]) {
        x++;
        y++;
      }
      nextV[offset + k] = x;
      if (x >= an && y >= bm) {
        foundD = d;
        break;
      }
    }
    v = nextV;
    if (foundD >= 0) break;
  }

  if (foundD >= 0) {
    const middle: DiffOp[] = [];
    let x = an;
    let y = bm;
    for (let d = foundD; d > 0; d--) {
      const prev = trace[d]!;
      const k = x - y;
      let prevK: number;
      if (k === -d || (k !== d && prev[offset + k - 1]! < prev[offset + k + 1]!)) {
        prevK = k + 1;
      } else {
        prevK = k - 1;
      }
      const prevX = prev[offset + prevK]!;
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) {
        x--;
        y--;
        middle.push({ type: 'equal', line: a[x]!, oldLine: prefix + x + 1, newLine: prefix + y + 1 });
      }
      if (x === prevX) {
        y--;
        middle.push({ type: 'insert', line: b[y]!, oldLine: prefix + x, newLine: prefix + y + 1 });
      } else {
        x--;
        middle.push({ type: 'delete', line: a[x]!, oldLine: prefix + x + 1, newLine: prefix + y });
      }
    }
    while (x > 0 && y > 0) {
      x--;
      y--;
      middle.push({ type: 'equal', line: a[x]!, oldLine: prefix + x + 1, newLine: prefix + y + 1 });
    }
    middle.reverse();
    return [...prefixOps, ...middle, ...suffixOps];
  }

  const fallback: DiffOp[] = [
    ...a.map((line, i): DiffOp => ({ type: 'delete', line, oldLine: prefix + i + 1, newLine: prefix })),
    ...b.map((line, i): DiffOp => ({ type: 'insert', line, oldLine: prefix + an, newLine: prefix + i + 1 })),
  ];
  return [...prefixOps, ...fallback, ...suffixOps];
}

function buildHunks(ops: readonly DiffOp[], contextLines: number): Hunk[] {
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== 'equal') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const groups: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = groups[groups.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      groups.push({ start, end });
    }
  }

  return groups.map(({ start, end }) => {
    const slice = ops.slice(start, end + 1);
    const oldLines = slice.filter((op) => op.type !== 'insert').length;
    const newLines = slice.filter((op) => op.type !== 'delete').length;
    const firstOld = slice.find((op) => op.type !== 'insert');
    const firstNew = slice.find((op) => op.type !== 'delete');
    const anchor = slice[0]!;
    return {
      oldStart: oldLines === 0 ? anchor.oldLine : (firstOld?.oldLine ?? 1),
      oldLines,
      newStart: newLines === 0 ? anchor.newLine : (firstNew?.newLine ?? 1),
      newLines,
      ops: slice,
    };
  });
}

const paint = (enabled: boolean, code: string, text: string) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : text);

function lineOps(original: string | undefined, proposed: string): DiffOp[] {
  return computeLineOps(original === undefined ? [] : splitLines(original), splitLines(proposed));
}

/** Added and removed line counts of one file, counted from the same line diff as its hunks. */
export function countChangedLines(original: string | undefined, proposed: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const op of lineOps(original, proposed)) {
    if (op.type === 'insert') added++;
    else if (op.type === 'delete') removed++;
  }
  return { added, removed };
}

/**
 * One file as Git writes it (`diff --git`, `new file mode` for a new file), so that diff renderers
 * such as delta read the path and the file's status from it. Warden runs no Git command to produce it.
 */
export function formatUnifiedDiff(filePath: string, original: string | undefined, proposed: string, options: DiffFormatOptions = {}): string {
  const color = options.color === true;
  const contextLines = options.contextLines ?? 3;
  const isNew = original === undefined;
  const hunks = buildHunks(lineOps(original, proposed), contextLines);
  // Git ends a name that holds whitespace with a tab, which is how a reader finds where it stops.
  const nameEnd = /\s/.test(filePath) ? '\t' : '';

  const out: string[] = [paint(color, '1', `diff --git a/${filePath} b/${filePath}`), ...(isNew ? [paint(color, '1', 'new file mode 100644')] : [])];
  // Git names the two sides only when hunks follow: an empty new file is these lines alone.
  if (hunks.length === 0 && isNew) return out.join('\n');
  out.push(paint(color, '1', isNew ? '--- /dev/null' : `--- a/${filePath}${nameEnd}`), paint(color, '1', `+++ b/${filePath}${nameEnd}`));

  for (const hunk of hunks) {
    const oldRange = hunk.oldLines === 1 ? `${hunk.oldStart}` : `${hunk.oldStart},${hunk.oldLines}`;
    const newRange = hunk.newLines === 1 ? `${hunk.newStart}` : `${hunk.newStart},${hunk.newLines}`;
    out.push(paint(color, '36', `@@ -${oldRange} +${newRange} @@`));
    for (const op of hunk.ops) {
      const terminated = op.line.endsWith('\n');
      // The terminator is not printed: a line that changed only in it shows as removed and added
      // with the same text.
      const text = op.line.replace(/\r?\n$/, '');
      if (op.type === 'equal') out.push(` ${text}`);
      else if (op.type === 'delete') out.push(paint(color, '31', `-${text}`));
      else out.push(paint(color, '32', `+${text}`));
      // Git's marker for a last line that has no terminator.
      if (!terminated) out.push('\\ No newline at end of file');
    }
  }
  return out.join('\n');
}

const labelOf = (filePath: string, branch: string | null | undefined) => (isPlanPath(filePath) ? formatPlanLabel(branch ?? null) : filePath);

/**
 * What a submission is, before any diff: the status line, the agent's summary, edits that cannot
 * be applied and the list of files. With one file the diff's own header already names it, so the
 * list is left out unless that file has no diff to show.
 */
export function formatSubmissionOverview(
  preview: EditPreview,
  submission: Pick<EditSubmission, 'summary'> & Partial<Pick<EditSubmission, 'id' | 'records'>>,
  options: DiffFormatOptions = {},
): string {
  const color = options.color === true;
  const out: string[] = [];
  const badge = paint(color, '1;34', 'Ready for Review');
  const countLabel = `${preview.files.length} ${preview.files.length === 1 ? 'file' : 'files'}`;
  out.push(`${badge} · ${countLabel}`);
  if (submission.summary.trim()) out.push(submission.summary.trim());

  if (preview.failures.length > 0) {
    out.push('');
    for (const failure of preview.failures) {
      out.push(paint(color, '33', `! Edit #${failure.id} cannot be applied: ${failure.reason}`));
    }
  }

  if (preview.files.length > 1 || preview.files.some((file) => file.proposed === undefined)) {
    out.push('');
    for (const file of preview.files) {
      const status = file.original === undefined ? 'A' : 'M';
      // No indent: after a hunk header, which an agent's summary may quote, a diff renderer takes
      // a line that starts with a space for a line of that hunk.
      let line = `${paint(color, status === 'A' ? '32' : '33', status)} ${labelOf(file.path, options.branch)}`;
      if (file.proposed !== undefined) {
        const { added, removed } = countChangedLines(file.original, file.proposed);
        if (added > 0) line += ` ${paint(color, '32', `+${added}`)}`;
        if (removed > 0) line += ` ${paint(color, '31', `-${removed}`)}`;
      } else {
        line += ` ${paint(color, '33', '(preview unavailable until stale edits are repaired)')}`;
      }
      out.push(line);
    }
  }
  return out.join('\n');
}

/**
 * The diffs of a submission and nothing else, so that a diff renderer reads no prose after a hunk:
 * delta draws every later line that starts with a space, `+` or `-` as part of that hunk. Empty
 * when no file has a preview.
 */
export function formatSubmissionDiffs(preview: EditPreview, options: DiffFormatOptions = {}): string {
  const out: string[] = [];
  for (const file of preview.files) {
    // The plan keeps its virtual path here; its label ("Plan (main)") is not a path.
    if (file.proposed !== undefined) out.push(formatUnifiedDiff(file.path, file.original, file.proposed, options));
  }
  return out.join('\n\n');
}

export function formatSubmissionReview(
  preview: EditPreview,
  submission: Pick<EditSubmission, 'summary'> & Partial<Pick<EditSubmission, 'id' | 'records'>>,
  options: DiffFormatOptions = {},
): string {
  const diffs = formatSubmissionDiffs(preview, options);
  return formatSubmissionOverview(preview, submission, options) + (diffs ? `\n\n${diffs}` : '');
}
