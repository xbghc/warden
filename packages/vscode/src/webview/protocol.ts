import type { Task } from '@warden/shared';
import type { WorkbenchState } from '../model.js';

export interface WorkbenchFileItem {
  path: string;
  create: boolean;
}

export type WorkbenchCardStatus = 'review' | 'running' | 'stopping' | 'stopped' | 'no_submission' | 'failed' | 'idle';

export interface WorkbenchTaskCard {
  id: string;
  title: string;
  channelLabel: string;
  status: WorkbenchCardStatus;
  statusLabel: string;
  summary?: string;
  notices: string[];
  files: WorkbenchFileItem[];
  canStop: boolean;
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

export interface WorkbenchViewModel {
  mode: 'loading' | 'setup' | 'ready';
  branch: string | null;
  bannerError?: string;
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
}

export type WorkbenchHostMessage =
  | { type: 'state'; state: WorkbenchViewModel }
  | { type: 'task-created'; requestId: string }
  | { type: 'task-create-failed'; requestId: string }
  | { type: 'focus-composer' };

export type WorkbenchClientMessage =
  | { type: 'ready' }
  | { type: 'configure-acp' }
  | { type: 'create-task'; requestId: string; prompt: string }
  | { type: 'stop-task'; taskId: string }
  | { type: 'accept-edits'; taskId: string }
  | { type: 'reject-edits'; taskId: string; comment: string }
  | { type: 'open-diff'; taskId: string; path: string }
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
  switch (raw.type) {
    case 'ready':
    case 'configure-acp':
      return { type: raw.type };
    case 'create-task': {
      const prompt = raw.prompt;
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100_000 || prompt.includes('\0'))
        throw new Error('Task descriptions must contain 1–100,000 characters.');
      return { type: 'create-task', requestId: id('requestId'), prompt: prompt.trim() };
    }
    case 'stop-task':
    case 'accept-edits':
    case 'delete-task':
    case 'rename-task':
    case 'move-task-to-branch':
      return { type: raw.type, taskId: id('taskId') };
    case 'reject-edits': {
      const comment = raw.comment;
      if (typeof comment !== 'string' || comment.length > 20_000 || comment.includes('\0')) throw new Error('Invalid rejection comment.');
      return { type: 'reject-edits', taskId: id('taskId'), comment: comment.trim() };
    }
    case 'open-diff': {
      const filePath = raw.path;
      if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 4_000 || filePath.includes('\0')) throw new Error('Invalid file path.');
      return { type: 'open-diff', taskId: id('taskId'), path: filePath };
    }
    case 'move-task': {
      if (raw.offset !== -1 && raw.offset !== 1) throw new Error('Invalid task move offset.');
      return { type: 'move-task', taskId: id('taskId'), offset: raw.offset };
    }
    default:
      throw new Error('Unknown workbench action.');
  }
}

export function buildWorkbenchViewModel(
  state: WorkbenchState,
  options: {
    setupRequired: boolean;
    previews: ReadonlyMap<string, TaskPreviewSummary>;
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
    const channelLabel = task.agent.kind === 'anthropic' ? `Anthropic · ${task.agent.model}` : 'ACP';
    const reviewing = state.reviewing.includes(task.id);
    const running = state.running.includes(task.id);
    const activity = state.activity[task.id];
    const detail = state.details[task.id];
    const taskErrors = state.errors.filter((error) => error.scope === `task:${task.id}`).map((error) => error.message);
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
      const baseLabel = activity === 'Connecting' ? 'Connecting…' : 'Reading files & proposing edits…';
      cards.push({
        id: task.id,
        title: task.title,
        channelLabel,
        status: 'running',
        statusLabel: queued > 0 ? `${baseLabel} · ${queued} queued ${queued === 1 ? 'comment' : 'comments'}` : baseLabel,
        notices: taskErrors,
        files: [],
        canStop: true,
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
        const canStop = state.running.includes(task.id);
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

  return {
    mode: 'ready',
    branch: state.branch,
    ...(bannerError ? { bannerError } : {}),
    cards,
    applied,
    branches,
  };
}
