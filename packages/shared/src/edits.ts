/**
 * Edits an agent proposes against the user's unmodified files. Every record is written against
 * the original text; nothing here reads or writes a file.
 */
export type EditRecord =
  | { id: number; kind: 'edit'; path: string; oldText: string; newText: string }
  | { id: number; kind: 'file'; path: string; content: string };

/** Records stay separate so a later version can accept them one at a time. */
export interface EditList {
  schemaVersion: 1;
  nextId: number;
  records: EditRecord[];
}

export type EditErrorCode =
  | 'invalid_input'
  | 'file_not_found'
  | 'file_exists'
  | 'no_match'
  | 'ambiguous_match'
  | 'overlap'
  | 'unknown_edit'
  | 'retry_limit'
  | 'pending_review'
  | 'nothing_to_submit'
  | 'task_finished';

export class EditError extends Error {
  constructor(
    readonly code: EditErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EditError';
  }
}

export interface PlannedWrite {
  path: string;
  content: string;
  create: boolean;
}
export interface EditFailure {
  id: number;
  reason: string;
}
export type EditPlan = { ok: true; writes: PlannedWrite[] } | { ok: false; failures: EditFailure[] };

export const emptyEditList = (): EditList => ({ schemaVersion: 1, nextId: 1, records: [] });

type Span = { start: number; end: number };

/** The only accepted anchor is text that occurs exactly once. */
function locate(text: string, needle: string): Span | 'missing' | 'ambiguous' {
  const start = text.indexOf(needle);
  if (start < 0) return 'missing';
  if (text.indexOf(needle, start + 1) >= 0) return 'ambiguous';
  return { start, end: start + needle.length };
}

const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

/** `original` is the file's current content, or undefined when the file does not exist. */
export function addEdit(
  list: EditList,
  original: string | undefined,
  input: { path: string; oldText: string; newText: string },
): { list: EditList; record: EditRecord } {
  const created = list.records.find((row) => row.kind === 'file' && row.path === input.path);
  if (created) throw new EditError('file_not_found', `${input.path} is the new file from edit #${created.id}. Remove #${created.id} and add the file again.`);
  if (original === undefined) throw new EditError('file_not_found', `${input.path} does not exist. Use add_file to create it.`);
  if (!input.oldText) throw new EditError('invalid_input', 'old_text must not be empty.');
  if (input.oldText === input.newText) throw new EditError('invalid_input', 'new_text is identical to old_text.');
  const span = locate(original, input.oldText);
  if (span === 'missing') throw new EditError('no_match', `old_text was not found in ${input.path}. Copy it exactly from the file, including whitespace.`);
  if (span === 'ambiguous')
    throw new EditError('ambiguous_match', `old_text occurs more than once in ${input.path}. Include more surrounding lines so it is unique.`);
  for (const row of list.records) {
    if (row.kind !== 'edit' || row.path !== input.path) continue;
    const other = locate(original, row.oldText);
    // An earlier edit the file has since moved away from is reported when the list is applied.
    if (typeof other === 'object' && overlaps(span, other))
      throw new EditError('overlap', `This overlaps edit #${row.id}. Remove #${row.id} first, then add one edit covering both changes.`);
  }
  const record: EditRecord = { id: list.nextId, kind: 'edit', ...input };
  return { list: { ...list, nextId: list.nextId + 1, records: [...list.records, record] }, record };
}

function pathsOverlapHierarchy(a: string, b: string): boolean {
  return a !== b && (a.startsWith(`${b}/`) || b.startsWith(`${a}/`));
}

export function addFile(list: EditList, exists: boolean, input: { path: string; content: string }): { list: EditList; record: EditRecord } {
  const created = list.records.find((row) => row.kind === 'file' && row.path === input.path);
  if (created) throw new EditError('file_exists', `Edit #${created.id} already creates ${input.path}. Remove #${created.id} first.`);
  const prefixClash = list.records.find((row) => pathsOverlapHierarchy(row.path, input.path));
  if (prefixClash) {
    throw new EditError('invalid_input', `${input.path} conflicts with path ${prefixClash.path} in edit #${prefixClash.id}.`);
  }
  if (exists) throw new EditError('file_exists', `${input.path} already exists. Use add_edit to change it.`);
  const record: EditRecord = { id: list.nextId, kind: 'file', ...input };
  return { list: { ...list, nextId: list.nextId + 1, records: [...list.records, record] }, record };
}

export function removeEdit(list: EditList, id: number): EditList {
  if (!list.records.some((row) => row.id === id)) throw new EditError('unknown_edit', `There is no edit #${id}.`);
  return { ...list, records: list.records.filter((row) => row.id !== id) };
}

/** One line per record: number, path and the first line of the original text. */
export function editSummary(list: EditList): string {
  if (!list.records.length) return 'No edits.';
  return list.records
    .map((row) => (row.kind === 'file' ? `#${row.id} ${row.path}: (new file)` : `#${row.id} ${row.path}: ${row.oldText.split(/\r?\n/, 1)[0]!.trim()}`))
    .join('\n');
}

/**
 * Match every record again in the files as they are now. One record that no longer applies
 * fails the whole plan: there is no merge and no partial result.
 */
export function planEdits(list: EditList, read: (path: string) => string | undefined): EditPlan {
  const failures: EditFailure[] = [];
  const writes: PlannedWrite[] = [];
  const byPath = new Map<string, Extract<EditRecord, { kind: 'edit' }>[]>();
  const claimedPaths: Array<{ id: number; path: string }> = [];
  for (const row of list.records) {
    const clash = claimedPaths.find((prior) => pathsOverlapHierarchy(prior.path, row.path));
    if (clash) {
      failures.push({ id: row.id, reason: `${row.path} conflicts with path ${clash.path} in edit #${clash.id}` });
      continue;
    }
    claimedPaths.push({ id: row.id, path: row.path });
    if (row.kind === 'file') {
      if (read(row.path) !== undefined) failures.push({ id: row.id, reason: `${row.path} now exists` });
      else writes.push({ path: row.path, content: row.content, create: true });
    } else byPath.set(row.path, [...(byPath.get(row.path) ?? []), row]);
  }
  for (const [path, rows] of byPath) {
    const original = read(path);
    const placed: { row: (typeof rows)[number]; span: Span }[] = [];
    for (const row of rows) {
      const span = original === undefined ? 'missing' : locate(original, row.oldText);
      if (original === undefined) failures.push({ id: row.id, reason: `${path} no longer exists` });
      else if (span === 'missing') failures.push({ id: row.id, reason: `its original text is no longer in ${path}` });
      else if (span === 'ambiguous') failures.push({ id: row.id, reason: `its original text now occurs more than once in ${path}` });
      else {
        const clash = placed.find((other) => overlaps(other.span, span));
        if (clash) failures.push({ id: row.id, reason: `it now overlaps edit #${clash.row.id} in ${path}` });
        else placed.push({ row, span });
      }
    }
    if (original === undefined || placed.length !== rows.length) continue;
    let content = original;
    // Replace from the end so earlier offsets stay valid.
    for (const { row, span } of placed.sort((a, b) => b.span.start - a.span.start))
      content = content.slice(0, span.start) + row.newText + content.slice(span.end);
    writes.push({ path, content, create: false });
  }
  return failures.length ? { ok: false, failures: failures.sort((a, b) => a.id - b.id) } : { ok: true, writes };
}

const text = (value: unknown): value is string => typeof value === 'string';

/** Saved lists are untrusted input: a damaged file must not become a write to the user's files. */
export function parseEditList(value: unknown): EditList {
  const list = value as EditList;
  const valid =
    !!list &&
    typeof list === 'object' &&
    list.schemaVersion === 1 &&
    Number.isSafeInteger(list.nextId) &&
    Array.isArray(list.records) &&
    list.records.every(
      (row) =>
        !!row &&
        Number.isSafeInteger(row.id) &&
        row.id > 0 &&
        row.id < list.nextId &&
        text(row.path) &&
        ((row.kind === 'edit' && text(row.oldText) && text(row.newText)) || (row.kind === 'file' && text(row.content))),
    ) &&
    new Set(list.records.map((row) => row.id)).size === list.records.length;
  if (!valid) throw new Error('The saved edit list is invalid.');
  return list;
}
