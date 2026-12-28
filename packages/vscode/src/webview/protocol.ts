import { formatPlanLabel, isPlanPath, normalizePlanStepKey, parsePlanDocument } from '@warden/shared';
import type { Task } from '@warden/shared';
import type { WorkbenchState } from '../model.js';

export type WorkbenchFace = 'tasks' | 'plan';

export interface WorkbenchFileItem {
  path: string;
  create: boolean;
}

export interface WorkbenchFileTreeFolder {
  kind: 'folder';
  name: string;
  folderPath: string;
  fileCount: number;
  children: WorkbenchFileTreeNode[];
}

export interface WorkbenchFileTreeFile {
  kind: 'file';
  name: string;
  path: string;
  create: boolean;
}

export type WorkbenchFileTreeNode = WorkbenchFileTreeFolder | WorkbenchFileTreeFile;

function compareTreeNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Group a flat list of changed files into a sorted directory tree, compacting single-child
 * directory chains (e.g. `packages/vscode/src/webview`) so narrow sidebars show full filenames.
 */
export function buildFileTree(files: readonly WorkbenchFileItem[], branch: string | null = null): WorkbenchFileTreeNode[] {
  interface DirBuilder {
    name: string;
    folderPath: string;
    dirs: Map<string, DirBuilder>;
    files: WorkbenchFileTreeFile[];
  }

  const planNodes: WorkbenchFileTreeFile[] = [];
  const root: DirBuilder = { name: '', folderPath: '', dirs: new Map(), files: [] };

  for (const item of files) {
    if (isPlanPath(item.path)) {
      planNodes.push({
        kind: 'file',
        name: formatPlanLabel(branch),
        path: item.path,
        create: item.create,
      });
      continue;
    }
    const normalized = item.path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalized) continue;
    const segments = normalized.split('/').filter(Boolean);
    const fileName = segments.pop()!;
    let current = root;
    for (const seg of segments) {
      let next = current.dirs.get(seg);
      if (!next) {
        const folderPath = current.folderPath ? `${current.folderPath}/${seg}` : seg;
        next = { name: seg, folderPath, dirs: new Map(), files: [] };
        current.dirs.set(seg, next);
      }
      current = next;
    }
    current.files.push({
      kind: 'file',
      name: fileName,
      path: item.path,
      create: item.create,
    });
  }

  const finalize = (dir: DirBuilder): { nodes: WorkbenchFileTreeNode[]; fileCount: number } => {
    const folderNodes: WorkbenchFileTreeFolder[] = [];
    let totalFiles = 0;

    const sortedDirs = [...dir.dirs.values()].sort((a, b) => compareTreeNames(a.name, b.name));
    for (const childDir of sortedDirs) {
      let compactedName = childDir.name;
      let cursor = childDir;
      while (cursor.files.length === 0 && cursor.dirs.size === 1) {
        const onlySubdir = [...cursor.dirs.values()][0]!;
        compactedName = `${compactedName}/${onlySubdir.name}`;
        cursor = onlySubdir;
      }
      const built = finalize(cursor);
      totalFiles += built.fileCount;
      folderNodes.push({
        kind: 'folder',
        name: compactedName,
        folderPath: cursor.folderPath,
        fileCount: built.fileCount,
        children: built.nodes,
      });
    }

    const sortedFiles = [...dir.files].sort((a, b) => compareTreeNames(a.name, b.name));
    totalFiles += sortedFiles.length;

    return { nodes: [...folderNodes, ...sortedFiles], fileCount: totalFiles };
  };

  return [...planNodes, ...finalize(root).nodes];
}

export type WorkbenchCardStatus = 'review' | 'running' | 'stopping' | 'stopped' | 'rejected' | 'no_submission' | 'failed' | 'idle';

export interface WorkbenchCandidateCard {
  runId: string;
  label: string;
  agentLabel: string;
  promptNote?: string;
  status: WorkbenchCardStatus;
  statusLabel: string;
  summary?: string;
  notices: string[];
  files: WorkbenchFileItem[];
  canStop: boolean;
  editCount?: number;
}

export interface WorkbenchTaskCard {
  id: string;
  title: string;
  naming?: boolean;
  channelLabel: string;
  status: WorkbenchCardStatus;
  statusLabel: string;
  summary?: string;
  notices: string[];
  files: WorkbenchFileItem[];
  canStop: boolean;
  editCount?: number;
  candidates?: WorkbenchCandidateCard[];
}

export interface WorkbenchAppliedRow {
  id: string;
  title: string;
}

export interface WorkbenchBranchTaskRow {
  id: string;
  title: string;
  statusLabel: string;
  canStop: boolean;
}

export interface WorkbenchBranchGroup {
  branch: string;
  tasks: WorkbenchBranchTaskRow[];
}

export type WorkbenchTab = 'active' | 'review' | 'applied' | 'branches';

export interface WorkbenchTabCounts {
  active: number;
  review: number;
  applied: number;
  branches: number;
}

export const MAX_INPUT_HISTORY = 50;

export function sanitizeInputHistory(raw: unknown, limit = MAX_INPUT_HISTORY): string[] {
  if (!Array.isArray(raw) || limit <= 0) return [];
  const clean: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.includes('\0')) continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 100_000) continue;
    const existing = clean.indexOf(trimmed);
    if (existing >= 0) clean.splice(existing, 1);
    clean.push(trimmed);
  }
  return clean.length > limit ? clean.slice(clean.length - limit) : clean;
}

export function appendInputHistory(history: readonly string[], prompt: string, limit = MAX_INPUT_HISTORY): string[] {
  if (limit <= 0 || prompt.includes('\0')) return [...history];
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 100_000) return [...history];
  const next = history.filter((entry) => entry !== trimmed);
  next.push(trimmed);
  return next.length > limit ? next.slice(next.length - limit) : next;
}

export type ComposerHistoryStep = { handled: false } | { handled: true; changed: false } | { handled: true; changed: true; value: string; cursor: number };

/**
 * Tracks Up/Down arrow history navigation for the task composer while preserving an unsaved draft,
 * temporary edits to recalled entries, and normal cursor movement inside multi-line prompts.
 */
export class ComposerHistory {
  private entries: string[] = [];
  private index = 0;
  private draft = '';
  private readonly edits = new Map<number, string>();
  private chainActive = false;

  constructor(initial: readonly string[] = []) {
    this.entries = sanitizeInputHistory(initial);
    this.index = this.entries.length;
  }

  get items(): readonly string[] {
    return this.entries;
  }

  syncEntries(incoming: readonly string[] | undefined): void {
    const next = sanitizeInputHistory(incoming ?? []);
    if (next.length === this.entries.length && next.every((entry, idx) => entry === this.entries[idx])) {
      return;
    }
    const wasAtDraft = this.index >= this.entries.length;
    const viewedEntry = !wasAtDraft ? this.entries[this.index] : undefined;
    this.entries = next;
    this.edits.clear();
    if (wasAtDraft) {
      this.index = this.entries.length;
      this.chainActive = false;
    } else {
      const relocated = viewedEntry !== undefined ? this.entries.lastIndexOf(viewedEntry) : -1;
      this.index = relocated >= 0 ? relocated : this.entries.length;
      if (relocated < 0) this.chainActive = false;
    }
  }

  recordSubmitted(prompt: string): void {
    this.entries = appendInputHistory(this.entries, prompt);
    this.index = this.entries.length;
    this.draft = '';
    this.edits.clear();
    this.chainActive = false;
  }

  setDraft(value: string): void {
    this.draft = value;
    this.index = this.entries.length;
    this.edits.clear();
    this.chainActive = false;
  }

  onInput(value: string): void {
    this.chainActive = false;
    if (this.index >= this.entries.length) {
      this.draft = value;
      return;
    }
    if (value === '' && this.draft === '') {
      this.index = this.entries.length;
      this.edits.clear();
      return;
    }
    if (value !== this.entries[this.index]) {
      this.edits.set(this.index, value);
    } else {
      this.edits.delete(this.index);
    }
  }

  breakChain(): void {
    this.chainActive = false;
  }

  navigate(direction: 'up' | 'down', value: string, selectionStart: number, selectionEnd: number): ComposerHistoryStep {
    if (this.entries.length === 0 || selectionStart !== selectionEnd) {
      return { handled: false };
    }
    const cursor = Math.max(0, Math.min(selectionStart, value.length));
    if (direction === 'up') {
      const onFirstLine = !value.slice(0, cursor).includes('\n');
      if (!this.chainActive && !onFirstLine) {
        return { handled: false };
      }
      if (this.index <= 0) {
        return this.chainActive ? { handled: true, changed: false } : { handled: false };
      }
      this.saveCurrentValue(value);
      this.index -= 1;
      const nextValue = this.edits.get(this.index) ?? this.entries[this.index]!;
      this.chainActive = true;
      return { handled: true, changed: true, value: nextValue, cursor: nextValue.length };
    }

    if (this.index >= this.entries.length) {
      return { handled: false };
    }
    const onLastLine = !value.slice(cursor).includes('\n');
    if (!this.chainActive && !onLastLine) {
      return { handled: false };
    }
    this.saveCurrentValue(value);
    this.index += 1;
    if (this.index >= this.entries.length) {
      this.index = this.entries.length;
      this.chainActive = false;
      return { handled: true, changed: true, value: this.draft, cursor: this.draft.length };
    }
    const nextValue = this.edits.get(this.index) ?? this.entries[this.index]!;
    this.chainActive = true;
    return { handled: true, changed: true, value: nextValue, cursor: nextValue.length };
  }

  private saveCurrentValue(value: string): void {
    if (this.index >= this.entries.length) {
      this.draft = value;
    } else if (value !== this.entries[this.index]) {
      this.edits.set(this.index, value);
    } else {
      this.edits.delete(this.index);
    }
  }
}

export type WorkbenchPlanStepStatus = 'done' | 'review' | 'running' | 'todo';

export interface WorkbenchPlanStepItem {
  line: number;
  text: string;
  status: WorkbenchPlanStepStatus;
  taskId?: string;
}

export interface WorkbenchPlanSectionView {
  heading?: string;
  notes?: string;
  steps: WorkbenchPlanStepItem[];
}

export interface WorkbenchPlanView {
  title: string;
  summary?: string;
  totalSteps: number;
  completedSteps: number;
  sections: WorkbenchPlanSectionView[];
}

export interface WorkbenchViewModel {
  mode: 'loading' | 'setup' | 'ready';
  face?: WorkbenchFace;
  branch: string | null;
  bannerError?: string;
  multiRunEnabled?: boolean;
  multiRunCount?: number;
  inputHistory?: string[];
  planInputHistory?: string[];
  plan?: WorkbenchPlanView;
  planCards?: WorkbenchTaskCard[];
  cards: WorkbenchTaskCard[];
  applied: WorkbenchAppliedRow[];
  branches: WorkbenchBranchGroup[];
}

export function computeWorkbenchTabCounts(model: WorkbenchViewModel): WorkbenchTabCounts {
  return {
    active: model.cards.length,
    review: model.cards.filter((card) => card.status === 'review').length,
    applied: model.applied.length,
    branches: model.branches.reduce((sum, group) => sum + group.tasks.length, 0),
  };
}

export function cardsForTab(model: WorkbenchViewModel, tab: 'active' | 'review'): WorkbenchTaskCard[] {
  return tab === 'review' ? model.cards.filter((card) => card.status === 'review') : model.cards;
}

export interface TaskPreviewSummary {
  files: WorkbenchFileItem[];
  notices: string[];
  checkedPlanSteps?: readonly string[];
}

export type WorkbenchHostMessage =
  | { type: 'state'; state: WorkbenchViewModel }
  | { type: 'task-created'; requestId: string }
  | { type: 'task-create-failed'; requestId: string }
  | { type: 'focus-composer' }
  | { type: 'prefill-composer'; prompt: string };

export type WorkbenchClientMessage =
  | { type: 'ready' }
  | { type: 'configure-acp' }
  | { type: 'toggle-multi-run' }
  | { type: 'create-task'; requestId: string; prompt: string }
  | { type: 'create-plan-task'; requestId: string; prompt: string }
  | { type: 'start-plan-step'; line: number; stepText: string }
  | { type: 'open-plan-editor' }
  | { type: 'clear-plan' }
  | { type: 'stop-task'; taskId: string; runId?: string }
  | { type: 'accept-edits'; taskId: string; runId?: string }
  | { type: 'reject-edits'; taskId: string; runId?: string }
  | { type: 'open-diff'; taskId: string; path: string; runId?: string }
  | { type: 'delete-task'; taskId: string }
  | { type: 'rename-task'; taskId: string }
  | { type: 'move-task'; taskId: string; offset: -1 | 1 }
  | { type: 'move-task-to-branch'; taskId: string };

/** A task continues only on the branch it was created on; one without a branch continues anywhere. */
export const onBranch = (task: Task, branch: string | null) => task.branch === null || task.branch === branch;

export function parseWorkbenchClientMessage(value: unknown): WorkbenchClientMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid workbench message.');
  const raw = value as Record<string, unknown>;
  const id = (field: string) => {
    const item = raw[field];
    if (typeof item !== 'string' || !item.trim() || item.length > 500 || item.includes('\0')) throw new Error(`Invalid ${field}.`);
    return item;
  };
  const optionalRunId = (): { runId?: string } => {
    const item = raw.runId;
    if (item === undefined) return {};
    if (typeof item !== 'string' || !item.trim() || item.length > 100 || item.includes('\0')) throw new Error('Invalid runId.');
    return { runId: item.trim() };
  };
  switch (raw.type) {
    case 'ready':
    case 'configure-acp':
    case 'toggle-multi-run':
    case 'open-plan-editor':
    case 'clear-plan':
      return { type: raw.type };
    case 'create-task':
    case 'create-plan-task': {
      const prompt = raw.prompt;
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100_000 || prompt.includes('\0'))
        throw new Error('Task descriptions must contain 1–100,000 characters.');
      return { type: raw.type, requestId: id('requestId'), prompt: prompt.trim() };
    }
    case 'start-plan-step': {
      const line = raw.line;
      const stepText = raw.stepText;
      if (!Number.isSafeInteger(line) || (line as number) < 1) throw new Error('Invalid plan step line.');
      if (typeof stepText !== 'string' || !stepText.trim() || stepText.length > 10_000 || stepText.includes('\0')) throw new Error('Invalid plan step text.');
      return { type: 'start-plan-step', line: line as number, stepText: stepText.trim() };
    }
    case 'stop-task':
    case 'accept-edits':
    case 'reject-edits':
      return { type: raw.type, taskId: id('taskId'), ...optionalRunId() };
    case 'delete-task':
    case 'rename-task':
    case 'move-task-to-branch':
      return { type: raw.type, taskId: id('taskId') };
    case 'open-diff': {
      const filePath = raw.path;
      if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 4_000 || filePath.includes('\0')) throw new Error('Invalid file path.');
      return { type: 'open-diff', taskId: id('taskId'), path: filePath, ...optionalRunId() };
    }
    case 'move-task': {
      if (raw.offset !== -1 && raw.offset !== 1) throw new Error('Invalid task move offset.');
      return { type: 'move-task', taskId: id('taskId'), offset: raw.offset };
    }
    default:
      throw new Error('Unknown workbench action.');
  }
}

function compactRunningPath(relativePath: string): string {
  if (isPlanPath(relativePath)) return 'branch plan';
  if (relativePath.length <= 32) return relativePath;
  const parts = relativePath.split('/');
  return parts.length >= 2 ? parts.slice(-2).join('/') : relativePath.slice(-32);
}

function formatRunningStep(activity: string | undefined, live?: { activeAction?: 'inspecting' | 'editing'; activeFile?: string }, queuedComments = 0): string {
  let baseLabel: string;
  if (activity === 'Connecting') {
    baseLabel = 'Connecting…';
  } else if (live?.activeFile) {
    const short = compactRunningPath(live.activeFile);
    baseLabel = live.activeAction === 'editing' ? `Editing ${short}` : `Inspecting ${short}`;
  } else {
    baseLabel = 'Reading files & proposing edits…';
  }
  return queuedComments > 0 ? `${baseLabel} · ${queuedComments} queued ${queuedComments === 1 ? 'comment' : 'comments'}` : baseLabel;
}

export function buildWorkbenchViewModel(
  state: WorkbenchState,
  options: {
    setupRequired: boolean;
    previews: ReadonlyMap<string, TaskPreviewSummary>;
    candidatePreviews?: ReadonlyMap<string, TaskPreviewSummary>;
    waitingElsewhere?: ReadonlySet<string>;
  },
): WorkbenchViewModel {
  if (!state.folder || state.loading || !state.ready) {
    return {
      mode: !state.loading && options.setupRequired ? 'setup' : 'loading',
      branch: state.branch,
      cards: [],
      applied: [],
      branches: [],
    };
  }

  const bannerError =
    state.errors
      .filter((error) => error.scope === 'tasks' || error.scope === 'load')
      .map((error) => error.message)
      .join('\n') || undefined;

  const cards: WorkbenchTaskCard[] = [];
  const applied: WorkbenchAppliedRow[] = [];

  for (const task of state.tasks) {
    if (!onBranch(task, state.branch)) continue;
    if (task.status === 'applied') {
      applied.push({ id: task.id, title: task.title });
      continue;
    }

    const candidateSnapshots = state.candidates?.[task.id];
    const taskErrors = state.errors.filter((error) => error.scope === `task:${task.id}`).map((error) => error.message);

    if (candidateSnapshots && candidateSnapshots.length > 0) {
      const candidateCards: WorkbenchCandidateCard[] = candidateSnapshots.map((cand) => {
        const candErrors = [...taskErrors, ...state.errors.filter((error) => error.scope === `task:${task.id}:${cand.runId}`).map((error) => error.message)];
        const candPreview = options.candidatePreviews?.get(`${task.id}:${cand.runId}`);
        const baseFields = {
          runId: cand.runId,
          label: cand.label,
          agentLabel: cand.agentLabel,
          ...(cand.promptNote ? { promptNote: cand.promptNote } : {}),
        };

        if (cand.reviewing) {
          return {
            ...baseFields,
            status: 'review',
            statusLabel: 'Ready for Review',
            ...(cand.detail ? { summary: cand.detail } : {}),
            notices: [...(candPreview?.notices ?? []), ...candErrors],
            files: candPreview?.files ?? [],
            canStop: false,
          };
        }
        if (cand.activity === 'Stopping') {
          return {
            ...baseFields,
            status: 'stopping',
            statusLabel: 'Stopping…',
            notices: candErrors,
            files: [],
            canStop: false,
          };
        }
        if (cand.running || cand.activity === 'Connecting' || cand.activity === 'Running') {
          return {
            ...baseFields,
            status: 'running',
            statusLabel: formatRunningStep(cand.activity, cand, cand.queuedComments),
            notices: candErrors,
            files: [],
            canStop: cand.canStop,
            ...(cand.editCount && cand.editCount > 0 ? { editCount: cand.editCount } : {}),
          };
        }
        if (cand.activity === 'Failed' || candErrors.length > 0) {
          const reasons = [...(cand.detail ? [cand.detail] : []), ...candErrors.filter((msg) => msg !== cand.detail)];
          return {
            ...baseFields,
            status: 'failed',
            statusLabel: 'Failed',
            summary: reasons.join('\n') || 'The candidate failed before submitting edits.',
            notices: [],
            files: [],
            canStop: false,
          };
        }
        if (cand.activity === 'No Submission') {
          return {
            ...baseFields,
            status: 'no_submission',
            statusLabel: 'No Submission',
            summary: cand.detail ?? 'The agent finished without submitting edits.',
            notices: [],
            files: [],
            canStop: false,
          };
        }
        if (cand.activity === 'Rejected') {
          return {
            ...baseFields,
            status: 'rejected',
            statusLabel: 'Rejected',
            summary: 'Result discarded.',
            notices: [],
            files: [],
            canStop: false,
          };
        }
        if (cand.activity === 'Stopped') {
          return {
            ...baseFields,
            status: 'stopped',
            statusLabel: 'Stopped',
            summary: 'Stopped before submitting edits.',
            notices: [],
            files: [],
            canStop: false,
          };
        }
        return {
          ...baseFields,
          status: 'idle',
          statusLabel: 'Inactive',
          summary: 'Session ended when the previous window closed.',
          notices: [],
          files: [],
          canStop: false,
        };
      });

      const total = candidateCards.length;
      const readyCandidates = candidateCards.filter((cand) => cand.status === 'review');
      const readyCount = readyCandidates.length;
      const runningCount = candidateCards.filter((cand) => cand.status === 'running').length;
      const stoppingCount = candidateCards.filter((cand) => cand.status === 'stopping').length;
      const canStop = candidateCards.some((cand) => cand.canStop);

      let status: WorkbenchCardStatus;
      let statusLabel: string;
      if (readyCount > 0) {
        status = 'review';
        statusLabel = `Ready for Review · ${readyCount}/${total}`;
      } else if (runningCount > 0) {
        status = 'running';
        statusLabel = `0/${total} ready`;
      } else if (stoppingCount > 0) {
        status = 'stopping';
        statusLabel = 'Stopping…';
      } else if (candidateCards.some((cand) => cand.status === 'failed')) {
        status = 'failed';
        statusLabel = `Failed · ${total}×`;
      } else if (candidateCards.some((cand) => cand.status === 'no_submission')) {
        status = 'no_submission';
        statusLabel = `No Submission · ${total}×`;
      } else if (candidateCards.some((cand) => cand.status === 'rejected')) {
        status = 'rejected';
        statusLabel = 'Rejected';
      } else if (candidateCards.some((cand) => cand.status === 'stopped')) {
        status = 'stopped';
        statusLabel = 'Stopped';
      } else {
        status = 'idle';
        statusLabel = 'Inactive';
      }

      const primary = readyCandidates[0] ?? candidateCards[0]!;
      const isNaming = Boolean(state.naming?.includes(task.id) && status === 'running');
      cards.push({
        id: task.id,
        title: task.title,
        ...(isNaming ? { naming: true } : {}),
        channelLabel: `${total}× Multi-Run`,
        status,
        statusLabel,
        ...(primary.summary ? { summary: primary.summary } : {}),
        notices: taskErrors,
        files: primary.files,
        canStop,
        candidates: candidateCards,
      });
      continue;
    }

    const channelLabel = task.agent.kind === 'anthropic' ? `Anthropic · ${task.agent.model}` : 'ACP';
    const reviewing = state.reviewing.includes(task.id);
    const running = state.running.includes(task.id);
    const activity = state.activity[task.id];
    const detail = state.details[task.id];
    const preview = options.previews.get(task.id);

    if (reviewing) {
      cards.push({
        id: task.id,
        title: task.title,
        channelLabel,
        status: 'review',
        statusLabel: 'Ready for Review',
        ...(detail ? { summary: detail } : {}),
        notices: [...(preview?.notices ?? []), ...taskErrors],
        files: preview?.files ?? [],
        canStop: false,
      });
      continue;
    }
    if (activity === 'Stopping') {
      cards.push({
        id: task.id,
        title: task.title,
        channelLabel,
        status: 'stopping',
        statusLabel: 'Stopping…',
        notices: taskErrors,
        files: [],
        canStop: false,
      });
      continue;
    }
    if (running || activity === 'Connecting' || activity === 'Running') {
      const queued = state.queuedComments?.[task.id] ?? 0;
      const live = state.progress?.[task.id];
      const isNaming = Boolean(state.naming?.includes(task.id));
      cards.push({
        id: task.id,
        title: task.title,
        ...(isNaming ? { naming: true } : {}),
        channelLabel,
        status: 'running',
        statusLabel: formatRunningStep(activity, live, queued),
        notices: taskErrors,
        files: [],
        canStop: true,
        ...(live?.editCount && live.editCount > 0 ? { editCount: live.editCount } : {}),
      });
      continue;
    }
    if (taskErrors.length > 0 || activity === 'Failed') {
      const reasons = [...(detail ? [detail] : []), ...taskErrors.filter((msg) => msg !== detail)];
      cards.push({
        id: task.id,
        title: task.title,
        channelLabel,
        status: 'failed',
        statusLabel: 'Failed',
        summary: reasons.join('\n') || 'The task failed before submitting edits.',
        notices: [],
        files: [],
        canStop: false,
      });
      continue;
    }
    if (activity === 'No Submission') {
      cards.push({
        id: task.id,
        title: task.title,
        channelLabel,
        status: 'no_submission',
        statusLabel: 'No Submission',
        summary: detail ?? 'The agent finished without submitting edits.',
        notices: [],
        files: [],
        canStop: false,
      });
      continue;
    }
    if (activity === 'Rejected') {
      cards.push({
        id: task.id,
        title: task.title,
        channelLabel,
        status: 'rejected',
        statusLabel: 'Rejected',
        summary: 'Result discarded.',
        notices: [],
        files: [],
        canStop: false,
      });
      continue;
    }
    if (activity === 'Stopped') {
      cards.push({
        id: task.id,
        title: task.title,
        channelLabel,
        status: 'stopped',
        statusLabel: 'Stopped',
        summary: 'Stopped before submitting edits.',
        notices: [],
        files: [],
        canStop: false,
      });
      continue;
    }
    cards.push({
      id: task.id,
      title: task.title,
      channelLabel,
      status: 'idle',
      statusLabel: 'Inactive',
      summary: 'Session ended when the previous window closed.',
      notices: [],
      files: [],
      canStop: false,
    });
  }

  const elsewhereNames = [...new Set(state.tasks.flatMap((task) => (onBranch(task, state.branch) ? [] : [task.branch!])))].sort();
  const branches: WorkbenchBranchGroup[] = elsewhereNames.map((branch) => ({
    branch,
    tasks: state.tasks
      .filter((task) => task.branch === branch)
      .map((task) => {
        const canStop = state.running.includes(task.id) || Boolean(state.candidates?.[task.id]?.some((cand) => cand.canStop));
        const statusLabel =
          task.status === 'applied'
            ? 'Applied'
            : options.waitingElsewhere?.has(task.id)
              ? 'Review waiting'
              : canStop
                ? 'Running'
                : (state.activity[task.id] ?? 'Open');
        return { id: task.id, title: task.title, statusLabel, canStop };
      }),
  }));

  const planTaskSet = new Set(state.planTasks ?? []);
  const isPlanOnlyFiles = (files: readonly WorkbenchFileItem[]) => files.length > 0 && files.every((item) => isPlanPath(item.path));
  const planCards = cards.filter((card) => {
    if (planTaskSet.has(card.id)) return true;
    if (card.candidates?.length) {
      const ready = card.candidates.filter((cand) => cand.status === 'review');
      return ready.length > 0 && ready.every((cand) => isPlanOnlyFiles(cand.files));
    }
    return card.status === 'review' && isPlanOnlyFiles(card.files);
  });

  let plan: WorkbenchPlanView | undefined;
  if (state.planMarkdown && state.planMarkdown.trim().length > 0) {
    const parsed = parsePlanDocument(state.planMarkdown);
    const stepLive = new Map<string, { status: 'review' | 'running'; taskId: string }>();
    const recordStepState = (stepKey: string, status: 'review' | 'running', taskId: string) => {
      const existing = stepLive.get(stepKey);
      if (!existing || (existing.status === 'running' && status === 'review')) {
        stepLive.set(stepKey, { status, taskId });
      }
    };

    for (const card of cards) {
      const linkedStep = state.stepTasks?.[card.id];
      if (linkedStep) {
        if (card.status === 'review') recordStepState(linkedStep, 'review', card.id);
        else if (card.status === 'running' || card.status === 'stopping') recordStepState(linkedStep, 'running', card.id);
      }
      if (card.status === 'review') {
        if (card.candidates?.length) {
          for (const cand of card.candidates) {
            if (cand.status !== 'review') continue;
            for (const key of options.candidatePreviews?.get(`${card.id}:${cand.runId}`)?.checkedPlanSteps ?? []) {
              recordStepState(key, 'review', card.id);
            }
          }
        } else {
          for (const key of options.previews.get(card.id)?.checkedPlanSteps ?? []) {
            recordStepState(key, 'review', card.id);
          }
        }
      }
    }

    plan = {
      title: parsed.title,
      ...(parsed.summary ? { summary: parsed.summary } : {}),
      totalSteps: parsed.totalSteps,
      completedSteps: parsed.completedSteps,
      sections: parsed.sections.map((section) => ({
        ...(section.heading ? { heading: section.heading } : {}),
        ...(section.notes ? { notes: section.notes } : {}),
        steps: section.steps.map((step) => {
          if (step.checked) return { line: step.line, text: step.text, status: 'done' as const };
          const live = stepLive.get(normalizePlanStepKey(step.text));
          if (live) return { line: step.line, text: step.text, status: live.status, taskId: live.taskId };
          return { line: step.line, text: step.text, status: 'todo' as const };
        }),
      })),
    };
  }

  return {
    mode: 'ready',
    ...(state.face ? { face: state.face } : {}),
    branch: state.branch,
    ...(bannerError ? { bannerError } : {}),
    ...(state.multiRunEnabled !== undefined ? { multiRunEnabled: state.multiRunEnabled } : {}),
    ...(state.multiRunCount !== undefined ? { multiRunCount: state.multiRunCount } : {}),
    ...(state.inputHistory && state.inputHistory.length > 0 ? { inputHistory: [...state.inputHistory] } : {}),
    ...(state.planInputHistory && state.planInputHistory.length > 0 ? { planInputHistory: [...state.planInputHistory] } : {}),
    ...(plan ? { plan } : {}),
    ...(planCards.length > 0 ? { planCards } : {}),
    cards,
    applied,
    branches,
  };
}
