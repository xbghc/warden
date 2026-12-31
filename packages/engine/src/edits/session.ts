import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile } from '../atomic.js';
import { addEdit, addFile, DiagnosticLog, EditError, editSummary, emptyEditList, parseEditList, planEdits, removeEdit } from '@warden/shared';
import type { EditFailure, EditList, EditRecord } from '@warden/shared';

export interface EditSubmission {
  id: string;
  /** The agent's own description of the change. */
  summary: string;
  submittedAt: string;
  records: EditRecord[];
}

export interface EditStore {
  load(): Promise<EditList | undefined>;
  save(list: EditList): Promise<void>;
}

export interface EditSessionOptions {
  /** The user's folder. Edits are matched against, and applied to, the files in it. */
  root: string;
  store: EditStore;
  /** Persists the submission metadata when the agent calls `submit`. */
  submitted?(submission: EditSubmission): void | Promise<void>;
  /** The agent assigned or refined a concise title for this task. */
  titled?(title: string): void | Promise<void>;
  /** Reports live edit-list mutations so the host can display the active target file and edit count. */
  editActivity?(event: { action: 'editing'; path: string; count: number } | { action: 'removed'; count: number }): void;
  changed?(): void;
  /** The plan this task comes from. The user writes it alone, so no edit may touch it. */
  planFile?: string;
  signal?: AbortSignal;
  log?: DiagnosticLog;
  maxFailures?: number;
}

export interface EditToolResult {
  text: string;
  isError: boolean;
}

export type ApplyEditListResult = { ok: true; written: string[] } | { ok: false; failures: EditFailure[] };

const string = { type: 'string' };
/** The five task tools, independent of how they reach the model. */
export const EDIT_TOOL_SPECS: { name: string; description: string; properties: Record<string, object>; required: string[] }[] = [
  {
    name: 'add_edit',
    description: 'Propose replacing text in an existing file. old_text must match the original file exactly and occur exactly once. Returns all current edits.',
    properties: { path: string, old_text: string, new_text: string },
    required: ['path', 'old_text', 'new_text'],
  },
  {
    name: 'add_file',
    description: 'Propose a new file with its complete content. Fails if the path already exists. Returns all current edits.',
    properties: { path: string, content: string },
    required: ['path', 'content'],
  },
  {
    name: 'remove_edit',
    description: 'Remove one edit or new file by its number. Returns all current edits.',
    properties: { id: { type: 'integer' } },
    required: ['id'],
  },
  {
    name: 'submit',
    description: 'Submit all current edits and save them for the user to review. Completes your proposal turn immediately.',
    properties: { summary: string, title: string },
    required: ['summary'],
  },
  {
    name: 'set_title',
    description: 'Set a short, specific title for this task (3-8 words, in the same language as the request). Call this early once you understand the change.',
    properties: { title: string },
    required: ['title'],
  },
];

/** Replace the saved list atomically so an interrupted write leaves the previous list. */
export function fileEditStore(file: string): EditStore {
  return {
    async load() {
      const saved = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      return saved === undefined ? undefined : parseEditList(JSON.parse(saved));
    },
    async save(list) {
      await replaceFile(file, JSON.stringify(list));
    },
  };
}

const enoentOrNotDir = (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
  throw error;
};

export function isGitMetadataSegment(segment: string): boolean {
  const trimmed = segment.replace(/[. ]+$/g, '').toLowerCase();
  return trimmed === '.git' || /^git~\d+$/.test(trimmed);
}

/** Paths are relative to the root. A symlinked parent must not carry a read or write outside it or into `.git`. */
export async function resolveInRoot(root: string, input: unknown, allowRoot = false) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw new EditError('invalid_input', 'path must be a file path.');
  // Reject virtual warden:* scheme URIs explicitly because ':' is a valid filename character on POSIX.
  if (/^warden:/i.test(input.trim())) throw new EditError('invalid_input', `${input} is not a project file path.`);
  const absolute = path.resolve(root, input);
  const relative = path.relative(root, absolute);
  const parts = relative ? relative.split(path.sep) : [];
  if ((!relative && !allowRoot) || parts[0] === '..' || path.isAbsolute(relative))
    throw new EditError('invalid_input', `${input} is outside the project folder.`);
  if (parts.some(isGitMetadataSegment)) throw new EditError('invalid_input', 'Git metadata is not available.');
  let existing = absolute;
  while (!(await lstat(existing).catch(enoentOrNotDir))) existing = path.dirname(existing);
  const [canonical, target] = await Promise.all([realpath(root), realpath(existing)]);
  const inside = path.relative(canonical, target);
  const insideParts = inside ? inside.split(path.sep) : [];
  if (insideParts[0] === '..' || path.isAbsolute(inside)) throw new EditError('invalid_input', `${input} resolves outside the project folder.`);
  const tail = path.relative(existing, absolute);
  const tailParts = tail ? tail.split(path.sep) : [];
  if (insideParts.some(isGitMetadataSegment) || tailParts.some(isGitMetadataSegment)) {
    throw new EditError('invalid_input', 'Git metadata is not available.');
  }
  return { absolute, relative: parts.join('/') };
}

/**
 * Windows libuv maps `ERROR_PATH_NOT_FOUND` (including when an ancestor path component is a regular
 * file rather than a directory) to `ENOENT` instead of `ENOTDIR`. Walk up to the nearest existing
 * ancestor inside `stopAt` to check whether a non-directory blocks traversal on all platforms.
 */
async function hasNonDirectoryAncestor(absolute: string, stopAt?: string): Promise<boolean> {
  const ceiling = stopAt ? path.resolve(stopAt) : undefined;
  let current = path.dirname(absolute);
  while (true) {
    if (ceiling && current.toLowerCase() === ceiling.toLowerCase()) return false;
    const linkInfo = await lstat(current).catch(enoentOrNotDir);
    if (linkInfo) {
      if (linkInfo.isDirectory()) return false;
      const targetInfo = linkInfo.isSymbolicLink() ? await stat(current).catch(() => undefined) : undefined;
      return !targetInfo?.isDirectory();
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

async function readRegularFile(absolute: string, stopAt?: string): Promise<string | undefined> {
  const info = await lstat(absolute).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOTDIR') throw new EditError('invalid_input', 'A parent path component is not a directory.');
    if (error.code === 'ENOENT') {
      if (await hasNonDirectoryAncestor(absolute, stopAt)) {
        throw new EditError('invalid_input', 'A parent path component is not a directory.');
      }
      return undefined;
    }
    throw error;
  });
  if (!info) return undefined;
  if (!info.isFile()) throw new EditError('invalid_input', 'The path is not a regular file.');
  return readFile(absolute, 'utf8');
}

export type DiskTargetInspection = { state: 'missing' } | { state: 'file'; content: string } | { state: 'non_file' } | { state: 'parent_not_dir' };

export async function inspectDiskEditTarget(absolute: string, stopAt?: string): Promise<DiskTargetInspection> {
  try {
    const info = await lstat(absolute);
    if (!info.isFile()) return { state: 'non_file' };
    return { state: 'file', content: await readFile(absolute, 'utf8') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') return { state: 'parent_not_dir' };
    if (code === 'ENOENT') {
      if (await hasNonDirectoryAncestor(absolute, stopAt)) return { state: 'parent_not_dir' };
      return { state: 'missing' };
    }
    throw error;
  }
}

/**
 * Statelessly matches every record in a persisted edit list against the current files on disk and
 * writes all of them, or none if any edit no longer matches. Invokes no model.
 */
export async function applyEditList(root: string, list: EditList, options?: { log?: DiagnosticLog }): Promise<ApplyEditListResult> {
  const log = (options?.log ?? new DiagnosticLog()).child({ component: 'edits' });
  if (!list.records.length) throw new EditError('nothing_to_submit', 'There are no edits to apply.');

  const files = new Map<string, { absolute: string; inspection: DiskTargetInspection }>();
  for (const row of list.records) {
    if (files.has(row.path)) continue;
    const target = await resolveInRoot(root, row.path);
    const inspection = await inspectDiskEditTarget(target.absolute, root);
    files.set(row.path, { absolute: target.absolute, inspection });
  }

  const preFailures: EditFailure[] = [];
  for (const row of list.records) {
    const entry = files.get(row.path)!;
    if (entry.inspection.state === 'parent_not_dir') {
      preFailures.push({ id: row.id, reason: `cannot access ${row.path} because a parent path is a file` });
    } else if (entry.inspection.state === 'non_file') {
      preFailures.push({
        id: row.id,
        reason: row.kind === 'file' ? `${row.path} now exists` : `${row.path} is not a regular file`,
      });
    }
  }

  const plan = planEdits(list, (file) => {
    const entry = files.get(file)!;
    if (entry.inspection.state === 'file') return entry.inspection.content;
    if (entry.inspection.state === 'non_file') return '';
    return undefined;
  });
  if (preFailures.length > 0 || !plan.ok) {
    const byId = new Map<number, EditFailure>();
    if (!plan.ok) for (const f of plan.failures) byId.set(f.id, f);
    for (const f of preFailures) byId.set(f.id, f);
    const failures = [...byId.values()].sort((a, b) => a.id - b.id);
    log.write('info', 'edits.apply.stale', { failed: failures.map((row) => row.id).join(',') });
    return { ok: false, failures };
  }

  const written: string[] = [];
  try {
    for (const write of plan.writes) {
      const { absolute } = files.get(write.path)!;
      if (write.create) await mkdir(path.dirname(absolute), { recursive: true });
      // wx: a file that appeared since the check above is the user's and must not be replaced.
      await writeFile(absolute, write.content, { flag: write.create ? 'wx' : 'w' });
      written.push(write.path);
      log.write('debug', 'edits.apply.written', { created: write.create });
    }
  } catch (error) {
    log.write('error', 'edits.apply.failed', { written: written.length, total: plan.writes.length });
    throw new Error(
      `Applying the edits failed after writing ${written.length} of ${plan.writes.length} files (${written.join(', ') || 'none'}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  log.write('info', 'edits.apply.ok', { files: written.length });
  return { ok: true, written };
}

/**
 * One turn's edit list and its five agent tools. `submit` saves the submission metadata immediately
 * and ends the turn statelessly; only an explicit user acceptance later calls `applyEditList`.
 */
export class EditSession {
  private readonly log: DiagnosticLog;
  private readonly maxFailures: number;
  private list: EditList = emptyEditList();
  private loaded?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private failures = 0;
  private submittedSubmission?: EditSubmission;

  constructor(private readonly options: EditSessionOptions) {
    this.log = (options.log ?? new DiagnosticLog()).child({ component: 'edits' });
    this.maxFailures = options.maxFailures ?? 5;
  }

  snapshot() {
    return {
      list: this.list,
      submitted: this.submittedSubmission,
      finished: Boolean(this.submittedSubmission),
    };
  }

  /** A new user message gives the agent a fresh retry allowance. */
  turnStarted() {
    this.failures = 0;
  }

  /** Waits for any in-flight serialized tool call to settle before closing or deleting artifacts. */
  async drain(): Promise<void> {
    await this.queue;
  }

  private isAborted(signal: AbortSignal): boolean {
    return signal.aborted || Boolean(this.options.signal?.aborted);
  }

  /** Tool calls can arrive in parallel; each sees the list its predecessor left. */
  call(name: string, input: unknown, signal: AbortSignal): Promise<EditToolResult> {
    const run = this.queue.then(() => this.run(name, input, signal));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async run(name: string, input: unknown, signal: AbortSignal): Promise<EditToolResult> {
    const fail = (error: unknown): EditToolResult => {
      if (!(error instanceof EditError)) throw error;
      this.log.write('info', 'edits.tool.rejected', { tool: name, code: error.code, failures: this.failures });
      return { text: `Error (${error.code}): ${error.message}`, isError: true };
    };
    try {
      if (this.isAborted(signal)) {
        if (name === 'submit') return { text: 'The submission was withdrawn before saving. Nothing was applied.', isError: true };
        throw new EditError('task_finished', 'This turn has ended.');
      }
      this.loaded ??= this.load();
      await this.loaded;
      if (this.isAborted(signal)) {
        if (name === 'submit') return { text: 'The submission was withdrawn before saving. Nothing was applied.', isError: true };
        throw new EditError('task_finished', 'This turn has ended.');
      }
      if (this.submittedSubmission) {
        throw new EditError('task_finished', 'Edits have already been submitted for review. Do not call any more tools.');
      }
      const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
      if (name === 'set_title') {
        const cleanTitle = typeof args.title === 'string' ? args.title.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
        if (!cleanTitle) throw new EditError('invalid_input', 'title must be a non-empty string.');
        await this.options.titled?.(cleanTitle);
        this.log.write('info', 'edits.title.set', { length: cleanTitle.length });
        return { text: `Task title set to "${cleanTitle}".`, isError: false };
      }
      if (name === 'submit') return await this.submit(args, signal);
      if (name === 'remove_edit') {
        if (!Number.isSafeInteger(args.id)) throw new EditError('invalid_input', 'id must be an edit number.');
        await this.replace(removeEdit(this.list, args.id as number), signal);
        this.options.editActivity?.({ action: 'removed', count: this.list.records.length });
      } else if (name === 'add_edit' || name === 'add_file') {
        await this.add(name, args, signal);
      } else {
        throw new EditError('invalid_input', `Unknown tool ${name}.`);
      }
      this.log.write('info', 'edits.tool.ok', { tool: name, records: this.list.records.length });
      return { text: `Current edits:\n${editSummary(this.list)}`, isError: false };
    } catch (error) {
      return fail(error);
    }
  }

  private async load() {
    this.list = (await this.options.store.load()) ?? emptyEditList();
    this.log.write('debug', 'edits.loaded', { records: this.list.records.length });
  }

  private async replace(list: EditList, signal: AbortSignal) {
    if (this.isAborted(signal)) {
      throw new EditError('task_finished', 'This turn has ended.');
    }
    await this.options.store.save(list);
    this.list = list;
    this.options.changed?.();
  }

  private async add(name: 'add_edit' | 'add_file', args: Record<string, unknown>, signal: AbortSignal) {
    if (this.failures >= this.maxFailures)
      throw new EditError('retry_limit', `${this.maxFailures} edits in a row were rejected. Stop adding edits and tell the user what went wrong.`);
    try {
      const file = await resolveInRoot(this.options.root, args.path);
      if (file.relative.toLowerCase() === this.options.planFile?.toLowerCase())
        throw new EditError('invalid_input', `${file.relative} is the user's plan. Only the user changes it.`);
      if (name === 'add_file') {
        if (typeof args.content !== 'string') throw new EditError('invalid_input', 'content must be a string.');
        const info = await lstat(file.absolute).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOTDIR') {
            throw new EditError('invalid_input', `Cannot create ${file.relative}: a parent path component is an existing file.`);
          }
          if (error.code === 'ENOENT') {
            if (await hasNonDirectoryAncestor(file.absolute, this.options.root)) {
              throw new EditError('invalid_input', `Cannot create ${file.relative}: a parent path component is an existing file.`);
            }
            return undefined;
          }
          throw error;
        });
        await this.replace(addFile(this.list, Boolean(info), { path: file.relative, content: args.content }).list, signal);
      } else {
        if (typeof args.old_text !== 'string' || typeof args.new_text !== 'string')
          throw new EditError('invalid_input', 'old_text and new_text must be strings.');
        const original = await readRegularFile(file.absolute, this.options.root);
        await this.replace(addEdit(this.list, original, { path: file.relative, oldText: args.old_text, newText: args.new_text }).list, signal);
      }
      this.options.editActivity?.({ action: 'editing', path: file.relative, count: this.list.records.length });
      this.failures = 0;
    } catch (error) {
      if (error instanceof EditError) this.failures++;
      throw error;
    }
  }

  private async submit(args: Record<string, unknown>, signal: AbortSignal): Promise<EditToolResult> {
    if (!this.list.records.length) throw new EditError('nothing_to_submit', 'There are no edits to submit.');
    if (this.isAborted(signal)) {
      return { text: 'The submission was withdrawn before saving. Nothing was applied.', isError: true };
    }
    if (typeof args.title === 'string') {
      const cleanTitle = args.title.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (cleanTitle) await this.options.titled?.(cleanTitle);
    }
    if (this.isAborted(signal)) {
      return { text: 'The submission was withdrawn before saving. Nothing was applied.', isError: true };
    }
    const submission: EditSubmission = {
      id: randomUUID(),
      summary: typeof args.summary === 'string' ? args.summary.slice(0, 4_000) : '',
      submittedAt: new Date().toISOString(),
      records: this.list.records,
    };
    await this.options.submitted?.(submission);
    if (this.isAborted(signal)) {
      this.log.write('info', 'edits.submit.withdrawn', { submission: submission.id, aborted: true });
      return { text: 'The submission was withdrawn before saving. Nothing was applied.', isError: true };
    }
    this.submittedSubmission = submission;
    this.options.changed?.();
    this.log.write('info', 'edits.submit.saved', { submission: submission.id, records: submission.records.length });
    return {
      text: 'Your edits have been submitted and saved for the user to review. This turn is complete; do not call any more tools.',
      isError: false,
    };
  }
}
