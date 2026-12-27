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

function splitLines(content: string): string[] {
  if (content.length === 0) return [];
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  // A trailing newline terminates the last line rather than starting an extra empty line.
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Myers O((N+M)D) line diff with a distance cap so pathological inputs remain linear in memory and time. */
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

  const maxD = an + bm;
  if (maxD <= MAX_MYERS_DISTANCE) {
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

export function formatUnifiedDiff(filePath: string, original: string | undefined, proposed: string, options: DiffFormatOptions = {}): string {
  const color = options.color === true;
  const contextLines = options.contextLines ?? 3;
  const isNew = original === undefined;
  const oldLines = isNew ? [] : splitLines(original);
  const newLines = splitLines(proposed);
  const ops = computeLineOps(oldLines, newLines);
  const hunks = buildHunks(ops, contextLines);

  const out: string[] = [
    paint(color, '1', isNew ? `diff --warden a/${filePath} b/${filePath} (new file)` : `diff --warden a/${filePath} b/${filePath}`),
    paint(color, '1', isNew ? '--- /dev/null' : `--- a/${filePath}`),
    paint(color, '1', `+++ b/${filePath}`),
  ];

  if (hunks.length === 0) {
    if (isNew) out.push(paint(color, '2', '(empty new file)'));
    else if (original !== proposed) out.push(paint(color, '2', '(newline difference at end of file)'));
    return out.join('\n');
  }

  for (const hunk of hunks) {
    const oldRange = hunk.oldLines === 1 ? `${hunk.oldStart}` : `${hunk.oldStart},${hunk.oldLines}`;
    const newRange = hunk.newLines === 1 ? `${hunk.newStart}` : `${hunk.newStart},${hunk.newLines}`;
    out.push(paint(color, '36', `@@ -${oldRange} +${newRange} @@`));
    for (const op of hunk.ops) {
      if (op.type === 'equal') out.push(` ${op.line}`);
      else if (op.type === 'delete') out.push(paint(color, '31', `-${op.line}`));
      else out.push(paint(color, '32', `+${op.line}`));
    }
  }
  return out.join('\n');
}

export function formatSubmissionReview(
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

  for (const file of preview.files) {
    const label = isPlanPath(file.path) ? formatPlanLabel(options.branch ?? null) : file.path;
    out.push('');
    if (file.proposed !== undefined) {
      out.push(formatUnifiedDiff(label, file.original, file.proposed, options));
    } else {
      out.push(paint(color, '33', `${label}: preview unavailable until stale edits are repaired.`));
    }
  }
  return out.join('\n');
}
