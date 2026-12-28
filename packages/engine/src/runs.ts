import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { DiagnosticLog } from '@warden/shared';
import type { EditFailure } from '@warden/shared';
import { replaceFile } from './atomic.js';
import type { ReviewCommentInput } from './edits/review-comments-format.js';
import { WardenError } from './errors.js';
import { processExited } from './liveness.js';
import { withFileLock } from './lock.js';
import { dataDirectory } from './tasks.js';

export type CandidatePhase = 'running' | 'review' | 'stopped' | 'rejected' | 'no_submission' | 'failed';

export type CandidateTarget = { kind: 'acp'; profileId?: string } | { kind: 'anthropic'; model: string };

export interface PersistedWorkerOwner {
  pid: number;
  startedAt: string;
  token: string;
  spawning?: boolean;
  /** True only when `pid` is a dedicated single-candidate background `warden __worker` OS process. */
  detached?: boolean;
}

export interface PersistedSubmissionMeta {
  id: string;
  summary: string;
  submittedAt: string;
}

export interface PersistedPendingRevision {
  comment?: string;
  failures?: EditFailure[];
  /** Preserves the prior submission so an aborted/off-branch revision before turn start never loses it. */
  previousSubmission?: PersistedSubmissionMeta;
}

export interface PersistedCandidateState {
  runId: string;
  label: string;
  agentLabel: string;
  promptNote?: string;
  target: CandidateTarget;
  phase: CandidatePhase;
  updatedAt: string;
  worker?: PersistedWorkerOwner;
  submission?: PersistedSubmissionMeta;
  previousSummary?: string;
  pendingRevision?: PersistedPendingRevision;
  detail?: string;
  queuedComments: ReviewCommentInput[];
}

export interface PersistedTaskRun {
  schemaVersion: 1;
  taskId: string;
  prompt: string;
  kind: 'task' | 'plan';
  stepKey?: string;
  multi: boolean;
  named?: boolean;
  namedByRunId?: string;
  userRenamed?: boolean;
  candidates: PersistedCandidateState[];
}

const VALID_PHASES = new Set<CandidatePhase>(['running', 'review', 'stopped', 'rejected', 'no_submission', 'failed']);
const activeWorkerTokens = new Set<string>();

export function registerActiveWorkerToken(token: string): void {
  activeWorkerTokens.add(token);
}

export function unregisterActiveWorkerToken(token: string): void {
  activeWorkerTokens.delete(token);
}

function isSafeTaskId(value: string): boolean {
  return Boolean(value && !value.includes('/') && !value.includes('\\') && !value.includes('..') && !value.includes('\0'));
}

export function editsFilePath(directory: string, taskId: string, multi: boolean, runId = 'run-1'): string {
  if (!isSafeTaskId(taskId) || !isSafeTaskId(runId)) {
    throw new WardenError(400, 'Invalid task or candidate identifier.', 'invalid_task_id');
  }
  return !multi && runId === 'run-1' ? path.join(directory, 'edits', `${taskId}.json`) : path.join(directory, 'edits', `${taskId}.${runId}.json`);
}

export async function removeTaskArtifacts(directory: string, taskId: string): Promise<void> {
  if (!isSafeTaskId(taskId)) return;
  const runFile = path.join(directory, 'runs', `${taskId}.json`);
  const editsDir = path.join(directory, 'edits');
  const entries = await readdir(editsDir).catch(() => [] as string[]);
  await Promise.all([
    rm(runFile, { force: true }).catch(() => undefined),
    ...entries
      .filter((name) => name === `${taskId}.json` || (name.startsWith(`${taskId}.run-`) && name.endsWith('.json')))
      .map((name) => rm(path.join(editsDir, name), { force: true }).catch(() => undefined)),
  ]);
}

function parseCandidate(raw: unknown): PersistedCandidateState {
  if (!raw || typeof raw !== 'object') throw new WardenError(409, 'The saved task run state is invalid.', 'state_invalid');
  const cand = raw as PersistedCandidateState;
  const validTarget =
    !!cand.target &&
    typeof cand.target === 'object' &&
    ((cand.target.kind === 'acp' && (cand.target.profileId === undefined || typeof cand.target.profileId === 'string')) ||
      (cand.target.kind === 'anthropic' && typeof cand.target.model === 'string' && cand.target.model.length > 0));
  const validSubmission =
    cand.submission === undefined ||
    (!!cand.submission &&
      typeof cand.submission === 'object' &&
      typeof cand.submission.id === 'string' &&
      typeof cand.submission.summary === 'string' &&
      typeof cand.submission.submittedAt === 'string');
  const validWorker =
    cand.worker === undefined ||
    (!!cand.worker &&
      typeof cand.worker === 'object' &&
      Number.isSafeInteger(cand.worker.pid) &&
      typeof cand.worker.startedAt === 'string' &&
      typeof cand.worker.token === 'string' &&
      (cand.worker.spawning === undefined || typeof cand.worker.spawning === 'boolean') &&
      (cand.worker.detached === undefined || typeof cand.worker.detached === 'boolean'));
  const validComments =
    Array.isArray(cand.queuedComments) &&
    cand.queuedComments.every(
      (item) =>
        !!item &&
        typeof item === 'object' &&
        typeof item.id === 'string' &&
        typeof item.path === 'string' &&
        Number.isSafeInteger(item.startLine) &&
        Number.isSafeInteger(item.endLine) &&
        (item.side === 'current' || item.side === 'proposed') &&
        typeof item.body === 'string',
    );
  if (
    typeof cand.runId !== 'string' ||
    !isSafeTaskId(cand.runId) ||
    typeof cand.label !== 'string' ||
    typeof cand.agentLabel !== 'string' ||
    !VALID_PHASES.has(cand.phase) ||
    typeof cand.updatedAt !== 'string' ||
    !validTarget ||
    !validSubmission ||
    !validWorker ||
    !validComments
  ) {
    throw new WardenError(409, 'The saved task run state is invalid.', 'state_invalid');
  }
  return cand;
}

export function parsePersistedTaskRun(value: unknown): PersistedTaskRun {
  if (!value || typeof value !== 'object') throw new WardenError(409, 'The saved task run state is invalid.', 'state_invalid');
  const run = value as PersistedTaskRun;
  if (
    run.schemaVersion !== 1 ||
    typeof run.taskId !== 'string' ||
    !isSafeTaskId(run.taskId) ||
    typeof run.prompt !== 'string' ||
    (run.kind !== 'task' && run.kind !== 'plan') ||
    typeof run.multi !== 'boolean' ||
    !Array.isArray(run.candidates) ||
    run.candidates.length === 0
  ) {
    throw new WardenError(409, 'The saved task run state is invalid.', 'state_invalid');
  }
  for (const cand of run.candidates) parseCandidate(cand);
  return run;
}

function isDeadRunningCandidate(cand: PersistedCandidateState, nowMs: number, isLocallyActive?: (runId: string, token?: string) => boolean): boolean {
  if (cand.phase !== 'running') return false;
  if (cand.worker && activeWorkerTokens.has(cand.worker.token)) return false;
  if (isLocallyActive?.(cand.runId, cand.worker?.token)) return false;
  if (cand.worker) {
    if (cand.worker.pid === process.pid) {
      const graceAgeMs = nowMs - Date.parse(cand.updatedAt);
      if (Number.isFinite(graceAgeMs) && graceAgeMs < 2_000) return false;
      return true;
    }
    if (cand.worker.spawning) {
      const ageMs = nowMs - Date.parse(cand.updatedAt);
      return processExited(cand.worker.pid, cand.worker.startedAt) && ageMs > 2_000;
    }
    return processExited(cand.worker.pid, cand.worker.startedAt);
  }
  const ageMs = nowMs - Date.parse(cand.updatedAt);
  return Number.isFinite(ageMs) && ageMs > 15_000;
}

/**
 * Persists per-task stateless run and submission records in `$XDG_DATA_HOME/warden/<id>/runs/<taskId>.json`
 * so the CLI, VS Code extension and Neovim (`warden rpc`) share live task runs and waiting reviews.
 */
export class RunStore {
  readonly directory: string;
  readonly runsDirectory: string;
  readonly editsDirectory: string;
  private readonly log: DiagnosticLog;

  constructor(
    readonly folder: string,
    directory = dataDirectory(folder),
    log = new DiagnosticLog(),
  ) {
    this.directory = directory;
    this.runsDirectory = path.join(directory, 'runs');
    this.editsDirectory = path.join(directory, 'edits');
    this.log = log.child({ component: 'runs' });
  }

  filePath(taskId: string): string {
    if (!isSafeTaskId(taskId)) throw new WardenError(400, 'Invalid task identifier.', 'invalid_task_id');
    return path.join(this.runsDirectory, `${taskId}.json`);
  }

  async load(taskId: string): Promise<PersistedTaskRun | undefined> {
    const file = this.filePath(taskId);
    const saved = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (saved === undefined) return undefined;
    try {
      return parsePersistedTaskRun(JSON.parse(saved));
    } catch (error) {
      if (error instanceof SyntaxError) throw new WardenError(409, 'The saved task run state is invalid.', 'state_invalid');
      throw error;
    }
  }

  /**
   * Loads a task run and automatically transitions any candidate whose worker process died
   * unexpectedly while `phase === 'running'` to `'failed'`.
   */
  async loadReconciled(taskId: string, isLocallyActive?: (runId: string, token?: string) => boolean): Promise<PersistedTaskRun | undefined> {
    const current = await this.load(taskId);
    if (!current) return undefined;
    const nowMs = Date.now();
    if (!current.candidates.some((cand) => isDeadRunningCandidate(cand, nowMs, isLocallyActive))) {
      return current;
    }
    return this.changeIfExists(taskId, (fresh) => {
      let changed = false;
      const checkMs = Date.now();
      const nowIso = new Date(checkMs).toISOString();
      for (const cand of fresh.candidates) {
        if (isDeadRunningCandidate(cand, checkMs, isLocallyActive)) {
          if (cand.submission) {
            cand.phase = 'review';
            cand.worker = undefined;
            cand.pendingRevision = undefined;
            cand.detail = undefined;
            cand.updatedAt = nowIso;
          } else {
            cand.phase = 'failed';
            cand.detail = 'The agent worker process exited unexpectedly before submitting edits.';
            cand.worker = undefined;
            cand.pendingRevision = undefined;
            cand.queuedComments = [];
            cand.updatedAt = nowIso;
          }
          changed = true;
        }
      }
      return { save: changed, value: fresh };
    });
  }

  async create(run: PersistedTaskRun): Promise<PersistedTaskRun> {
    parsePersistedTaskRun(run);
    const file = this.filePath(run.taskId);
    return withFileLock(`${file}.lock`, async () => {
      await replaceFile(file, JSON.stringify(run, null, 2));
      this.log.write('info', 'runs.created', { task: run.taskId, candidates: run.candidates.length, multi: run.multi });
      return run;
    });
  }

  async change<T>(taskId: string, apply: (run: PersistedTaskRun) => T | Promise<T>): Promise<T> {
    const file = this.filePath(taskId);
    return withFileLock(`${file}.lock`, async () => {
      const current = await this.load(taskId);
      if (!current) throw new WardenError(404, 'This task run no longer exists.', 'task_not_found');
      const result = await apply(current);
      await replaceFile(file, JSON.stringify(current, null, 2));
      return result;
    });
  }

  async changeIfExists<T>(
    taskId: string,
    apply: (run: PersistedTaskRun) => { save: boolean; value: T } | Promise<{ save: boolean; value: T }>,
  ): Promise<T | undefined> {
    const file = this.filePath(taskId);
    return withFileLock(`${file}.lock`, async () => {
      const current = await this.load(taskId);
      if (!current) return undefined;
      const { save, value } = await apply(current);
      if (save) await replaceFile(file, JSON.stringify(current, null, 2));
      return value;
    });
  }

  async remove(taskId: string): Promise<void> {
    const file = this.filePath(taskId);
    await withFileLock(`${file}.lock`, async () => {
      await removeTaskArtifacts(this.directory, taskId);
    });
  }
}

function isTransientWatchFilename(name: string): boolean {
  return name.endsWith('.tmp') || name.endsWith('.lock') || name.endsWith('.stale') || name.includes('.lock.');
}

type WatchedDirKind = 'root' | 'json-records' | 'plans-root' | 'plan-branch';

/**
 * Watches `$XDG_DATA_HOME/warden/<id>/` (`tasks.json`, `runs/<id>.json`, `edits/<id>.json`, `plans/<branch>/<slug>.md`)
 * for changes written by sibling processes (such as detached CLI runs or another editor frontend),
 * ignoring lock directories, directory-self metadata events (such as macOS FSEvents `filename = null`
 * when `mkdir` creates a `.lock` directory) and atomic-rename `.tmp` files.
 */
export class DataDirectoryWatcher {
  private readonly watchers = new Map<string, FSWatcher>();
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(
    private readonly directory: string,
    private readonly onChanged: () => void,
    private readonly debounceMs = 40,
  ) {}

  async start(): Promise<void> {
    if (this.closed) return;
    const runsDir = path.join(this.directory, 'runs');
    const editsDir = path.join(this.directory, 'edits');
    const plansDir = path.join(this.directory, 'plans');
    const dirs = [this.directory, runsDir, editsDir, plansDir];
    await Promise.all(dirs.map((dir) => mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined)));
    if (this.closed) return;

    this.watchDir(this.directory, 'root');
    this.watchDir(runsDir, 'json-records');
    this.watchDir(editsDir, 'json-records');
    this.watchDir(plansDir, 'plans-root');
    await this.syncPlanSubdirs(false);
  }

  private async syncPlanSubdirs(notifyOnNew: boolean): Promise<void> {
    if (this.closed) return;
    const plansDir = path.join(this.directory, 'plans');
    const entries = await readdir(plansDir, { withFileTypes: true }).catch(() => []);
    if (this.closed) return;
    let added = false;
    for (const entry of entries) {
      if (entry.isDirectory() && !isTransientWatchFilename(entry.name)) {
        const subDir = path.join(plansDir, entry.name);
        if (!this.watchers.has(subDir)) {
          this.watchDir(subDir, 'plan-branch');
          added = true;
        }
      }
    }
    if (added && notifyOnNew) this.poke();
  }

  private watchDir(dir: string, kind: WatchedDirKind): void {
    if (this.closed || this.watchers.has(dir)) return;
    try {
      const watcher = watch(dir, (_event, filename) => {
        const name = typeof filename === 'string' ? filename : undefined;
        if (!name || isTransientWatchFilename(name)) return;
        if (kind === 'root') {
          if (name === 'tasks.json') this.poke();
          return;
        }
        if (kind === 'json-records') {
          if (name.endsWith('.json')) this.poke();
          return;
        }
        if (kind === 'plans-root') {
          void this.syncPlanSubdirs(true);
          return;
        }
        if (name.endsWith('.md')) this.poke();
      });
      watcher.on('error', () => {
        watcher.close();
        if (this.watchers.get(dir) === watcher) this.watchers.delete(dir);
      });
      this.watchers.set(dir, watcher);
    } catch {
      // Fallback: window focus and explicit refresh still re-read disk state.
    }
  }

  poke(): void {
    if (this.closed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (!this.closed) this.onChanged();
    }, this.debounceMs);
  }

  close(): void {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }
}
