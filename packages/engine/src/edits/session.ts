import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile } from '../atomic.js';
import {
  addEdit,
  addFile,
  DiagnosticLog,
  EditError,
  editSummary,
  emptyEditList,
  isPlanPath,
  parseEditList,
  planEdits,
  removeEdit,
  WARDEN_PLAN_PATH,
} from '@warden/shared';
import type { EditList, EditRecord } from '@warden/shared';

export interface EditSubmission {
  id: string;
  /** The agent's own description of the change. */
  summary: string;
  records: EditRecord[];
}
export type EditVerdict =
  | { decision: 'accept' }
  | { decision: 'reject'; comment: string }
  | { decision: 'stale'; failures: readonly { id: number; reason: string }[]; comment?: string };
export interface EditStore {
  load(): Promise<EditList | undefined>;
  save(list: EditList): Promise<void>;
}
export interface EditSessionOptions {
  /** The user's folder. Edits are matched against, and applied to, the files in it. */
  root: string;
  /** Optional external Markdown file holding the checked-out branch's planning document (`warden:plan.md`). */
  planFile?: string;
  store: EditStore;
  /** Resolves when the user decides. The signal aborts when the agent stops waiting. */
  review(submission: EditSubmission, signal: AbortSignal): Promise<EditVerdict>;
  /** The edits are in the user's files; the task and its agent session are over. */
  applied(submission: EditSubmission): void;
  /** An accepted submission no longer matched the files on disk; nothing was written and the agent was asked to redo them. */
  stale?(failures: readonly { id: number; reason: string }[]): void;
  /** The agent assigned or refined a concise title for this task. */
  titled?(title: string): void | Promise<void>;
  /** Reports live edit-list mutations so the host can display the active target file and edit count. */
  editActivity?(event: { action: 'editing'; path: string; count: number } | { action: 'removed'; count: number }): void;
  changed?(): void;
  log?: DiagnosticLog;
  maxFailures?: number;
}
export interface EditToolResult {
  text: string;
  isError: boolean;
}
const string = { type: 'string' };
/** The five edit tools, independent of how they reach the model. */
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
    description: 'Submit all current edits for the user to review. Returns only after the user has decided.',
    properties: { summary: string, title: string },
    required: ['summary'],
  },
  {
    name: 'set_title',
    description: 'Set a short, specific title for this task (3-8 words, in the same language as the request). Call this early once you understand the change.',
    properties: { title: string },
    required: ['title'],
  },
  {
    name: 'read_plan',
    description: 'Read the current branch Markdown planning document (path "warden:plan.md") as saved by Warden, without your pending edits.',
    properties: {},
    required: [],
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

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
  throw error;
};

/** Paths are relative to the root. A symlinked parent must not carry a read or write outside it. */
export async function resolveInRoot(root: string, input: unknown, allowRoot = false) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw new EditError('invalid_input', 'path must be a file path.');
  const absolute = path.resolve(root, input);
  const relative = path.relative(root, absolute);
  const parts = relative.split(path.sep);
  if ((!relative && !allowRoot) || parts[0] === '..' || path.isAbsolute(relative))
    throw new EditError('invalid_input', `${input} is outside the project folder.`);
  if (parts.includes('.git')) throw new EditError('invalid_input', 'Git metadata is not available.');
  let existing = absolute;
  while (!(await lstat(existing).catch(missing))) existing = path.dirname(existing);
  const [canonical, target] = await Promise.all([realpath(root), realpath(existing)]);
  const inside = path.relative(canonical, target);
  if (inside.split(path.sep)[0] === '..' || path.isAbsolute(inside)) throw new EditError('invalid_input', `${input} resolves outside the project folder.`);
  return { absolute, relative: parts.join('/') };
}

/**
 * One task's edit list and its five agent tools. The agent keeps reading the user's files as
 * they are; only an accepted submission writes to them.
 */
export class EditSession {
  private readonly log: DiagnosticLog;
  private readonly maxFailures: number;
  private list: EditList = emptyEditList();
  private loaded?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private failures = 0;
  private pending?: EditSubmission;
  private finished = false;

  constructor(private readonly options: EditSessionOptions) {
    this.log = (options.log ?? new DiagnosticLog()).child({ component: 'edits' });
    this.maxFailures = options.maxFailures ?? 5;
  }

  snapshot() {
    return { list: this.list, pending: this.pending, finished: this.finished };
  }

  /** A new user message gives the agent a fresh retry allowance. */
  turnStarted() {
    this.failures = 0;
  }

  /** Tool calls can arrive in parallel; each sees the list its predecessor left. */
  call(name: string, input: unknown, signal: AbortSignal): Promise<EditToolResult> {
    const run = this.queue.then(() => this.run(name, input, signal));
    // submit holds its caller, not the queue: the user may take minutes to decide.
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.then((step) => step.result);
  }

  private async run(name: string, input: unknown, signal: AbortSignal): Promise<{ result: Promise<EditToolResult> | EditToolResult }> {
    const fail = (error: unknown): EditToolResult => {
      if (!(error instanceof EditError)) throw error;
      this.log.write('info', 'edits.tool.rejected', { tool: name, code: error.code, failures: this.failures });
      return { text: `Error (${error.code}): ${error.message}`, isError: true };
    };
    try {
      this.loaded ??= this.load();
      await this.loaded;
      if (this.finished) throw new EditError('task_finished', 'The edits were applied and this task is finished.');
      if (this.pending) throw new EditError('pending_review', 'A submission is waiting for the user. Wait for submit to return.');
      const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
      if (name === 'set_title') {
        const cleanTitle = typeof args.title === 'string' ? args.title.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
        if (!cleanTitle) throw new EditError('invalid_input', 'title must be a non-empty string.');
        await this.options.titled?.(cleanTitle);
        this.log.write('info', 'edits.title.set', { length: cleanTitle.length });
        return { result: { text: `Task title set to "${cleanTitle}".`, isError: false } };
      }
      if (name === 'read_plan') {
        const plan = await this.readPlan();
        this.log.write('debug', 'edits.plan.read', { exists: plan !== undefined });
        return {
          result: {
            text: plan ?? `No plan exists for this branch yet. Use add_file with path "${WARDEN_PLAN_PATH}" to propose one.`,
            isError: false,
          },
        };
      }
      if (name === 'submit') return { result: this.submit(args, signal).catch(fail) };
      if (name === 'remove_edit') {
        if (!Number.isSafeInteger(args.id)) throw new EditError('invalid_input', 'id must be an edit number.');
        await this.replace(removeEdit(this.list, args.id as number));
        this.options.editActivity?.({ action: 'removed', count: this.list.records.length });
      } else if (name === 'add_edit' || name === 'add_file') await this.add(name, args);
      else throw new EditError('invalid_input', `Unknown tool ${name}.`);
      this.log.write('info', 'edits.tool.ok', { tool: name, records: this.list.records.length });
      return { result: { text: `Current edits:\n${editSummary(this.list)}`, isError: false } };
    } catch (error) {
      return { result: fail(error) };
    }
  }

  private async load() {
    this.list = (await this.options.store.load()) ?? emptyEditList();
    this.log.write('debug', 'edits.loaded', { records: this.list.records.length });
  }

  private async replace(list: EditList) {
    await this.options.store.save(list);
    this.list = list;
    this.options.changed?.();
  }

  private async add(name: 'add_edit' | 'add_file', args: Record<string, unknown>) {
    if (this.failures >= this.maxFailures)
      throw new EditError('retry_limit', `${this.maxFailures} edits in a row were rejected. Stop adding edits and tell the user what went wrong.`);
    try {
      const file = await this.resolveTarget(args.path);
      if (name === 'add_file') {
        if (typeof args.content !== 'string') throw new EditError('invalid_input', 'content must be a string.');
        const exists = file.isPlan ? (await this.readPlan()) !== undefined : !!(await lstat(file.absolute).catch(missing));
        await this.replace(addFile(this.list, exists, { path: file.relative, content: args.content }).list);
      } else {
        if (typeof args.old_text !== 'string' || typeof args.new_text !== 'string')
          throw new EditError('invalid_input', 'old_text and new_text must be strings.');
        const original = file.isPlan ? await this.readPlan() : await this.read(file.absolute);
        await this.replace(addEdit(this.list, original, { path: file.relative, oldText: args.old_text, newText: args.new_text }).list);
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
    if (typeof args.title === 'string') {
      const cleanTitle = args.title.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (cleanTitle) await this.options.titled?.(cleanTitle);
    }
    const submission: EditSubmission = {
      id: randomUUID(),
      summary: typeof args.summary === 'string' ? args.summary.slice(0, 4_000) : '',
      records: this.list.records,
    };
    this.pending = submission;
    this.options.changed?.();
    this.log.write('info', 'edits.submit.waiting', { submission: submission.id, records: submission.records.length });
    let verdict: EditVerdict;
    try {
      verdict = await this.options.review(submission, signal);
    } catch (error) {
      this.log.write('info', 'edits.submit.withdrawn', { submission: submission.id, aborted: signal.aborted });
      if (!signal.aborted) throw error;
      return { text: 'The submission was withdrawn before the user decided. Nothing was applied.', isError: true };
    } finally {
      this.pending = undefined;
      this.options.changed?.();
    }
    if (verdict.decision === 'reject') {
      this.failures = 0;
      this.log.write('info', 'edits.submit.rejected', { submission: submission.id });
      return { text: `The user did not accept these edits. Their feedback:\n${verdict.comment}\n\nCurrent edits:\n${editSummary(this.list)}`, isError: false };
    }
    if (verdict.decision === 'stale') {
      this.failures = 0;
      this.log.write('info', 'edits.submit.stale', { submission: submission.id, failed: verdict.failures.map((row) => row.id).join(',') });
      this.options.stale?.(verdict.failures);
      const lines = verdict.failures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}.`).join('\n');
      const feedbackBlock = verdict.comment?.trim() ? `\n\nTheir feedback:\n${verdict.comment.trim()}` : '';
      return {
        text: `Nothing was applied. The user changed files after you read them.\n${lines}${feedbackBlock}\nRead each file again, remove those edits, add them against the new content, then submit again.\n\nCurrent edits:\n${editSummary(this.list)}`,
        isError: true,
      };
    }
    return this.apply(submission);
  }

  /** Read every target, match all records again, then write. A failed match writes nothing. */
  private async apply(submission: EditSubmission): Promise<EditToolResult> {
    const files = new Map<string, { absolute: string; isPlan: boolean; content: string | undefined }>();
    for (const row of this.list.records) {
      if (files.has(row.path)) continue;
      const target = await this.resolveTarget(row.path);
      files.set(row.path, {
        absolute: target.absolute,
        isPlan: target.isPlan,
        content: target.isPlan ? await this.readPlan() : await this.read(target.absolute),
      });
    }
    const plan = planEdits(this.list, (file) => files.get(file)!.content);
    if (!plan.ok) {
      this.failures = 0;
      this.log.write('info', 'edits.apply.stale', { submission: submission.id, failed: plan.failures.map((row) => row.id).join(',') });
      this.options.stale?.(plan.failures);
      const lines = plan.failures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}.`).join('\n');
      return {
        text: `Nothing was applied. The user changed files after you read them.\n${lines}\nRead each file again, remove those edits, add them against the new content, then submit again.\n\nCurrent edits:\n${editSummary(this.list)}`,
        isError: true,
      };
    }
    const written: string[] = [];
    try {
      for (const write of plan.writes) {
        const { absolute, isPlan } = files.get(write.path)!;
        if (isPlan) {
          await replaceFile(absolute, write.content);
        } else {
          if (write.create) await mkdir(path.dirname(absolute), { recursive: true });
          // wx: a file that appeared since the check above is the user's and must not be replaced.
          await writeFile(absolute, write.content, { flag: write.create ? 'wx' : 'w' });
        }
        written.push(write.path);
        this.log.write('debug', 'edits.apply.written', { submission: submission.id, created: write.create, plan: isPlan });
      }
    } catch (error) {
      this.log.write('error', 'edits.apply.failed', { submission: submission.id, written: written.length, total: plan.writes.length });
      throw new Error(
        `Applying the edits failed after writing ${written.length} of ${plan.writes.length} files (${written.join(', ') || 'none'}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.finished = true;
    await this.replace(emptyEditList());
    this.log.write('info', 'edits.apply.ok', { submission: submission.id, files: written.length });
    this.options.applied(submission);
    return { text: 'The user accepted the edits and they were applied. This task is finished; do not call any more tools.', isError: false };
  }

  private async read(absolute: string) {
    const info = await lstat(absolute).catch(missing);
    if (!info) return undefined;
    if (!info.isFile()) throw new EditError('invalid_input', 'The path is not a regular file.');
    return readFile(absolute, 'utf8');
  }

  private async readPlan(): Promise<string | undefined> {
    if (!this.options.planFile) throw new EditError('invalid_input', 'Branch planning is not configured for this session.');
    const saved = await this.read(this.options.planFile);
    return saved !== undefined && saved.trim().length > 0 ? saved : undefined;
  }

  private async resolveTarget(input: unknown): Promise<{ absolute: string; relative: string; isPlan: boolean }> {
    if (isPlanPath(input)) {
      if (!this.options.planFile) throw new EditError('invalid_input', 'Branch planning is not configured for this session.');
      return { absolute: this.options.planFile, relative: WARDEN_PLAN_PATH, isPlan: true };
    }
    const resolved = await resolveInRoot(this.options.root, input);
    return { ...resolved, isPlan: false };
  }
}
