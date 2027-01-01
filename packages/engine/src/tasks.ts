import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { replaceFile } from './atomic.js';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DiagnosticLog, moveBefore } from '@warden/shared';
import type { Task, TaskAgent, WardenState } from '@warden/shared';
import { WardenError } from './errors.js';
import { withFileLock } from './lock.js';

export function normalizeFolderKey(folder: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return folder;
  let resolved = path.win32.resolve(folder);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // Keep the resolved path when the folder does not exist on disk yet.
  }
  return resolved.toLowerCase();
}

/** Warden's records live outside the user's folder, one directory per folder. */
export function dataDirectory(folder: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const base = env.XDG_DATA_HOME?.trim() ? env.XDG_DATA_HOME : path.join(os.homedir(), '.local', 'share');
  const key = normalizeFolderKey(folder, platform);
  return path.join(base, 'warden', createHash('sha1').update(key).digest('hex').slice(0, 12));
}

const emptyState = (): WardenState => ({ schemaVersion: 3, tasks: [] });

function parse(value: unknown): WardenState {
  const state = value as WardenState;
  // Version 2 recorded no branch; its tasks belong to none and stay visible everywhere.
  if (state && (state.schemaVersion as number) === 2 && Array.isArray(state.tasks)) {
    state.schemaVersion = 3;
    for (const task of state.tasks) if (task) task.branch = null;
  }
  const valid =
    !!state &&
    state.schemaVersion === 3 &&
    Array.isArray(state.tasks) &&
    state.tasks.every(
      (task) =>
        !!task &&
        typeof task.id === 'string' &&
        typeof task.title === 'string' &&
        typeof task.createdAt === 'string' &&
        (task.status === 'open' || task.status === 'applied') &&
        (task.branch === null || (typeof task.branch === 'string' && !!task.branch)) &&
        (task.agent?.kind === 'acp' ||
          (task.agent?.kind === 'anthropic' &&
            typeof task.agent.model === 'string' &&
            (task.agent.providerId === undefined || typeof task.agent.providerId === 'string') &&
            (task.agent.providerLabel === undefined || typeof task.agent.providerLabel === 'string'))),
    );
  if (!valid) throw new WardenError(409, 'The saved task list is invalid. Inspect it before changing tasks.', 'state_invalid');
  return state;
}

function title(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 200 || /[\r\n]/.test(text)) throw new WardenError(400, 'A task title is one line of 1–200 characters.', 'invalid_title');
  return text;
}

/**
 * The ordered task list for one folder. Every change re-reads the file under a lock and replaces
 * it atomically, so two windows on the same folder do not overwrite each other.
 */
export class TaskStore {
  readonly directory: string;
  readonly file: string;
  private readonly log: DiagnosticLog;

  constructor(
    readonly folder: string,
    directory = dataDirectory(folder),
    log = new DiagnosticLog(),
  ) {
    this.directory = directory;
    this.file = path.join(directory, 'tasks.json');
    this.log = log.child({ component: 'tasks' });
  }

  async load(): Promise<WardenState> {
    const saved = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (saved === undefined) return emptyState();
    try {
      return parse(JSON.parse(saved));
    } catch (error) {
      if (error instanceof SyntaxError) throw new WardenError(409, 'The saved task list is invalid. Inspect it before changing tasks.', 'state_invalid');
      throw error;
    }
  }

  async task(id: string): Promise<Task> {
    const task = (await this.load()).tasks.find((row) => row.id === id);
    if (!task) throw new WardenError(404, 'This task no longer exists.', 'task_not_found');
    return task;
  }

  async create(input: { title: string; agent: TaskAgent; branch: string | null }): Promise<Task> {
    const task: Task = {
      id: randomUUID(),
      title: title(input.title),
      createdAt: new Date().toISOString(),
      agent: input.agent,
      status: 'open',
      branch: input.branch,
    };
    return this.change('create', (state) => {
      state.tasks.push(task);
      return task;
    });
  }

  rename(id: string, value: string): Promise<Task> {
    return this.change('rename', (state) => Object.assign(find(state, id), { title: title(value) }));
  }

  /** Continues a task on another branch, for one whose own branch was renamed, merged or deleted. */
  setBranch(id: string, branch: string | null): Promise<Task> {
    return this.change('branch', (state) => Object.assign(find(state, id), { branch }));
  }

  /** Accepted edits end a task; its record stays so the user can see what was done. */
  markApplied(id: string): Promise<Task> {
    return this.change('applied', (state) => Object.assign(find(state, id), { status: 'applied' as const }));
  }

  remove(id: string): Promise<void> {
    return this.change('remove', (state) => {
      find(state, id);
      state.tasks = state.tasks.filter((row) => row.id !== id);
    });
  }

  move(id: string, before: string | null): Promise<void> {
    return this.change('move', (state) => {
      const moved = moveBefore(state.tasks, id, before);
      if (!moved) throw new WardenError(404, 'This task no longer exists.', 'task_not_found');
      state.tasks = moved;
    });
  }

  private change<T>(operation: string, apply: (state: WardenState) => T): Promise<T> {
    return withFileLock(`${this.file}.lock`, async () => {
      const state = await this.load();
      const result = apply(state);
      await replaceFile(this.file, JSON.stringify(state, null, 2));
      this.log.write('info', 'tasks.changed', { operation, tasks: state.tasks.length });
      return result;
    });
  }
}

function find(state: WardenState, id: string): Task {
  const task = state.tasks.find((row) => row.id === id);
  if (!task) throw new WardenError(404, 'This task no longer exists.', 'task_not_found');
  return task;
}
