import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import {
  RunStore,
  TaskStore,
  acceptPersistedCandidate,
  commentOnPersistedCandidate,
  editsFilePath,
  executeCandidateTurn,
  flushPersistedQueuedComments,
  rejectPersistedCandidate,
  removePersistedQueuedComment,
  resolveAcpBinding,
  resolveModelProviderFromConfig,
  startStaleRevisionIfReview,
  stopPersistedTask,
} from '@warden/engine';
import type {
  AcceptCandidateResult,
  AcpProfile,
  AcpSession,
  AgentProcessInfo,
  ApiSession,
  EditSubmission,
  PersistedCandidateState,
  PersistedSubmissionMeta,
  PersistedTaskRun,
  ReviewCommentInput,
} from '@warden/engine';
import { DiagnosticLog } from '@warden/shared';
import type { AcpBinding, AcpConfiguration, AcpStatus, EditFailure, Task } from '@warden/shared';
import { inspectEffectiveUserConfig, readAcpProfiles, readAllowedTools, readEffectiveUserConfig } from './setup.js';

export interface TaskCandidateSpec {
  runId: string;
  label: string;
  agentLabel: string;
  promptNote?: string;
  target: { kind: 'acp'; profileId: string } | { kind: 'anthropic'; model: string; providerId?: string };
}

export interface TaskLiveProgress {
  activeAction?: 'inspecting' | 'editing';
  activeFile?: string;
  editCount: number;
}

export interface CandidateRunSnapshot {
  runId: string;
  label: string;
  agentLabel: string;
  promptNote?: string;
  editsFile: string;
  reviewing: boolean;
  running: boolean;
  canStop: boolean;
  activity?: string;
  detail?: string;
  queuedComments: number;
  activeAction?: 'inspecting' | 'editing';
  activeFile?: string;
  editCount?: number;
}

export interface ReviewLifecycleHandlers {
  commentsDispatched?: (folder: string, taskId: string, commentIds: string[], runId: string) => void;
  submissionReady?: (folder: string, taskId: string, submission: EditSubmission, runId: string) => void;
  editsApplied?: (folder: string, taskId: string, files: string[], runId: string) => void;
  candidateEnded?: (folder: string, taskId: string, runId?: string) => void;
}

export interface WaitingReviewView {
  binding: AcpBinding;
  runId: string;
  label: string;
  editsFile: string;
  submission: PersistedSubmissionMeta;
}

export interface TaskAgentProcess extends AgentProcessInfo {
  binding: AcpBinding;
  runId: string;
  runLabel: string;
  status: AcpStatus;
}

interface LocalCandidateTurn {
  folder: string;
  taskId: string;
  runId: string;
  runLabel: string;
  multi: boolean;
  binding: AcpBinding;
  token: string;
  abort: AbortController;
  stopping: boolean;
  session?: AcpSession | ApiSession;
  activeAction?: 'inspecting' | 'editing';
  activeFile?: string;
  editCount: number;
  promise: Promise<void>;
}

interface FolderStores {
  tasks: TaskStore;
  runs: RunStore;
}

/**
 * Orchestrates stateless proposal and revision turns inside VS Code while reading and updating
 * persisted `RunStore` records so tasks created or revised by the CLI or Neovim share full state.
 */
export class AcpConversations {
  private readonly localTurns = new Map<string, LocalCandidateTurn>();
  private readonly stores = new Map<string, FolderStores>();
  private readonly cachedTasks = new Map<string, Map<string, Task>>();
  private readonly cachedRuns = new Map<string, Map<string, PersistedTaskRun>>();
  private readonly cachedDiskProgress = new Map<string, Map<string, { editCount: number; lastPath?: string }>>();
  private readonly deleting = new Set<string>();
  private lifecycle: ReviewLifecycleHandlers = {};
  private readonly subscriptions: vscode.Disposable[] = [];
  private closed = false;

  constructor(
    private readonly changed: () => void,
    private readonly report: (error: unknown) => void,
    private readonly connectionFailed: (profile: AcpProfile, message: string) => void,
    private readonly defaultProfileId: () => string | undefined,
    private readonly log = new DiagnosticLog(),
    private readonly client?: () => Anthropic,
    private readonly taskChanged: () => void = () => {},
  ) {
    this.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration('warden.acpAgents') ||
          event.affectsConfiguration('warden.acpAllowedTools') ||
          event.affectsConfiguration('warden.multiRunAgents')
        ) {
          this.changed();
        }
      }),
    );
  }

  onReviewLifecycle(handlers: ReviewLifecycleHandlers) {
    this.lifecycle = handlers;
  }

  private taskKey(folder: string, taskId: string) {
    return JSON.stringify([folder, taskId]);
  }

  private turnKey(folder: string, taskId: string, runId: string) {
    return JSON.stringify([folder, taskId, runId]);
  }

  private profiles(): AcpProfile[] {
    return readAcpProfiles();
  }

  private profile(id?: string): AcpProfile {
    const resolvedId = id || this.defaultProfileId();
    if (!resolvedId) throw new Error('Connect an agent or open config.jsonc with Warden: Open Config first.');
    const profile = this.profiles().find((row) => row.id === resolvedId);
    if (!profile) throw new Error(`ACP agent profile "${resolvedId}" does not exist. Configure "acpAgents" in config.jsonc.`);
    return profile;
  }

  configuration(): AcpConfiguration {
    const inspected = inspectEffectiveUserConfig();
    if (!inspected.ok) return { status: 'invalid', message: inspected.message };
    const count = inspected.config.profiles.length;
    return count ? { status: 'configured', count } : { status: 'missing' };
  }

  private folderStores(folder: string): FolderStores {
    let existing = this.stores.get(folder);
    if (!existing) {
      const tasks = new TaskStore(folder, undefined, this.log);
      const runs = new RunStore(folder, tasks.directory, this.log);
      existing = { tasks, runs };
      this.stores.set(folder, existing);
    }
    return existing;
  }

  /** Syncs the latest persisted `Task` and `PersistedTaskRun` snapshot read by `Workbench.refresh()`. */
  syncPersistedState(
    folder: string,
    tasks: readonly Task[],
    runs: ReadonlyMap<string, PersistedTaskRun>,
    diskProgress: ReadonlyMap<string, { editCount: number; lastPath?: string }>,
  ) {
    this.cachedTasks.set(folder, new Map(tasks.map((task) => [task.id, task])));
    this.cachedRuns.set(folder, new Map(runs));
    this.cachedDiskProgress.set(folder, new Map(diskProgress));

    for (const local of this.localTurns.values()) {
      if (local.folder !== folder || local.stopping) continue;
      const run = runs.get(local.taskId);
      const cand = run?.candidates.find((c) => c.runId === local.runId);
      if (!run || cand?.phase !== 'running' || (cand.worker && cand.worker.token !== local.token)) {
        local.stopping = true;
        local.abort.abort('stopped');
      }
    }
  }

  isLocalTurnActive(folder: string, taskId: string, runId: string, token?: string): boolean {
    const turn = this.localTurns.get(this.turnKey(folder, taskId, runId));
    return Boolean(turn && (!token || turn.token === token));
  }

  private launchLocalTurn(folder: string, taskId: string, runId: string, runLabel: string, multi: boolean, binding: AcpBinding, token: string): Promise<void> {
    if (this.closed || !vscode.workspace.isTrusted) return Promise.resolve();
    const key = this.turnKey(folder, taskId, runId);
    const stores = this.folderStores(folder);
    const abort = new AbortController();

    const local: LocalCandidateTurn = {
      folder,
      taskId,
      runId,
      runLabel,
      multi,
      binding,
      token,
      abort,
      stopping: false,
      editCount: 0,
      promise: Promise.resolve(),
    };

    local.promise = executeCandidateTurn({
      folder,
      taskId,
      runId,
      token,
      tasks: stores.tasks,
      runs: stores.runs,
      resolveProfile: (profileId) => this.profile(profileId),
      resolveModelProvider: (providerId) => resolveModelProviderFromConfig(readEffectiveUserConfig(), providerId),
      allowedTools: () => readAllowedTools(),
      ...(this.client ? { client: this.client } : {}),
      signal: abort.signal,
      log: this.log,
      onChanged: () => this.taskChanged(),
      onSessionChange: (session) => {
        local.session = session;
        this.changed();
      },
      onFileActivity: (event) => {
        local.editCount = event.editCount;
        if (event.action === 'editing') {
          local.activeAction = 'editing';
          if (event.path) local.activeFile = event.path;
        } else if (event.action === 'inspecting') {
          if (local.activeAction !== 'editing' || local.editCount === 0) {
            local.activeAction = 'inspecting';
          }
          if (event.path) local.activeFile = event.path;
        }
        this.changed();
      },
      onMcpUnconnected: (turnBinding) => {
        void vscode.window
          .showWarningMessage(
            `Warden: the agent for “${turnBinding.title}” has not connected to Warden's edit tools, so it may be unable to propose edits. Check that the agent supports MCP servers passed over ACP.`,
            'Show Output',
          )
          .then((choice) => choice && vscode.commands.executeCommand('warden.showOutput'));
      },
      onCommentsFlushed: (commentIds) => {
        this.lifecycle.commentsDispatched?.(folder, taskId, commentIds, runId);
      },
      onSubmissionReady: (submission) => {
        this.lifecycle.submissionReady?.(folder, taskId, submission, runId);
      },
      onConnectionFailed: this.connectionFailed,
    })
      .then((outcome) => {
        if (outcome.outcome !== 'review') {
          this.lifecycle.candidateEnded?.(folder, taskId, runId);
        }
      })
      .catch((error) => {
        this.report(error);
      })
      .finally(() => {
        if (this.localTurns.get(key) === local) this.localTurns.delete(key);
        this.taskChanged();
      });

    this.localTurns.set(key, local);
    this.changed();
    return local.promise;
  }

  /** Persists a newly created task's candidate slots in `RunStore` and starts their stateless turns. */
  async start(folder: string, taskId: string, prompt: string, candidateSpecs?: readonly TaskCandidateSpec[], planFile?: string): Promise<void> {
    if (this.closed || !vscode.workspace.isTrusted) throw new Error('Open and trust a workspace first.');
    const tKey = this.taskKey(folder, taskId);
    if (this.deleting.has(tKey)) throw new Error('This task is being deleted.');

    const stores = this.folderStores(folder);
    const task = await stores.tasks.task(taskId);
    if (task.status === 'applied') throw new Error('This task is finished. Its edits were applied.');
    const binding = await resolveAcpBinding(stores.tasks, taskId);
    const nowIso = new Date().toISOString();
    const multi = Boolean(candidateSpecs && candidateSpecs.length > 0);

    const specs: TaskCandidateSpec[] =
      candidateSpecs && candidateSpecs.length > 0
        ? [...candidateSpecs]
        : [
            task.agent.kind === 'anthropic'
              ? {
                  runId: 'run-1',
                  label: '#1',
                  agentLabel: `${task.agent.providerLabel ?? 'Anthropic'} · ${task.agent.model}`,
                  target: {
                    kind: 'anthropic',
                    model: task.agent.model,
                    ...(task.agent.providerId ? { providerId: task.agent.providerId } : {}),
                  },
                }
              : {
                  runId: 'run-1',
                  label: '#1',
                  agentLabel: 'ACP',
                  target: { kind: 'acp', profileId: this.defaultProfileId() ?? '' },
                },
          ];

    const candidates: PersistedCandidateState[] = specs.map((spec) => ({
      runId: spec.runId,
      label: spec.label,
      agentLabel: spec.agentLabel,
      ...(spec.promptNote ? { promptNote: spec.promptNote } : {}),
      target: spec.target,
      phase: 'running',
      updatedAt: nowIso,
      worker: { pid: process.pid, startedAt: nowIso, token: randomUUID() },
      queuedComments: [],
    }));

    const persisted: PersistedTaskRun = {
      schemaVersion: 1,
      taskId,
      prompt,
      ...(planFile ? { planFile } : {}),
      multi,
      // A step of a plan keeps the user's own words for it.
      named: !!planFile,
      userRenamed: !!planFile,
      candidates,
    };

    await stores.runs.create(persisted);
    let folderMap = this.cachedRuns.get(folder);
    if (!folderMap) {
      folderMap = new Map();
      this.cachedRuns.set(folder, folderMap);
    }
    folderMap.set(taskId, persisted);

    const turnPromises = candidates.map((cand) => this.launchLocalTurn(folder, taskId, cand.runId, cand.label, multi, binding, cand.worker!.token));
    this.taskChanged();
    void Promise.allSettled(turnPromises);
  }

  /** Stops one candidate run (when `runId` is passed) or every active run of the task, including foreign CLI workers. */
  async stop(folder: string, taskId: string, runId?: string): Promise<void> {
    const stores = this.folderStores(folder);
    const matchingLocal = [...this.localTurns.values()].filter((item) => item.folder === folder && item.taskId === taskId && (!runId || item.runId === runId));
    for (const item of matchingLocal) {
      item.stopping = true;
      item.abort.abort();
    }
    this.log.write('info', 'task.stop.requested', { task: taskId, ...(runId ? { run: runId } : {}) });
    this.changed();
    await stopPersistedTask(stores.runs, taskId, runId);
    await Promise.allSettled(matchingLocal.map((item) => item.promise));
    this.lifecycle.candidateEnded?.(folder, taskId, runId);
    this.taskChanged();
  }

  /** Live task agent subprocesses currently running inside this VS Code window. */
  processes(): TaskAgentProcess[] {
    const list: TaskAgentProcess[] = [];
    for (const local of this.localTurns.values()) {
      const proc = local.session?.process();
      if (proc && local.session) {
        list.push({
          ...proc,
          binding: local.multi ? { ...local.binding, title: `${local.binding.title} (${local.runLabel})` } : local.binding,
          runId: local.runId,
          runLabel: local.runLabel,
          status: local.session.currentStatus(),
        });
      }
    }
    return list.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  async endProcess(folder: string, taskId: string, pid: number) {
    const target = [...this.localTurns.values()].find((item) => item.folder === folder && item.taskId === taskId && item.session?.process()?.pid === pid);
    if (!target) return;
    await this.stop(folder, taskId, target.runId);
  }

  private getCachedRun(folder: string, taskId: string): PersistedTaskRun | undefined {
    return this.cachedRuns.get(folder)?.get(taskId);
  }

  private getCachedTask(folder: string, taskId: string): Task | undefined {
    return this.cachedTasks.get(folder)?.get(taskId);
  }

  hasStoppableRun(folder: string, taskId: string, runId?: string): boolean {
    const localMatch = [...this.localTurns.values()].some(
      (item) => item.folder === folder && item.taskId === taskId && (!runId || item.runId === runId) && !item.stopping,
    );
    if (localMatch) return true;
    const run = this.getCachedRun(folder, taskId);
    if (!run) return false;
    if (runId) return run.candidates.find((c) => c.runId === runId)?.phase === 'running';
    return run.candidates.some((c) => c.phase === 'running');
  }

  isRunning(folder: string, taskId: string): boolean {
    const run = this.getCachedRun(folder, taskId);
    if (!run) {
      return [...this.localTurns.values()].some((item) => item.folder === folder && item.taskId === taskId && !item.stopping);
    }
    if (!run.multi) {
      const local = this.localTurns.get(this.turnKey(folder, taskId, 'run-1'));
      return run.candidates[0]?.phase === 'running' && !local?.stopping;
    }
    return (
      run.candidates.some((cand) => {
        const local = this.localTurns.get(this.turnKey(folder, taskId, cand.runId));
        return cand.phase === 'running' && !local?.stopping;
      }) && !run.candidates.some((cand) => cand.phase === 'review')
    );
  }

  reviews(folder?: string): WaitingReviewView[] {
    const list: WaitingReviewView[] = [];
    for (const [dirFolder, runMap] of this.cachedRuns.entries()) {
      if (folder && dirFolder !== folder) continue;
      const stores = this.folderStores(dirFolder);
      for (const [taskId, run] of runMap.entries()) {
        const task = this.getCachedTask(dirFolder, taskId);
        if (task?.status !== 'open') continue;
        const binding: AcpBinding = {
          folder: dirFolder,
          taskId,
          title: task.title,
          identity: `${task.id}:${task.createdAt}`,
        };
        for (const cand of run.candidates) {
          if (cand.phase === 'review' && cand.submission) {
            list.push({
              binding,
              runId: cand.runId,
              label: cand.label,
              editsFile: editsFilePath(stores.tasks.directory, taskId, run.multi, cand.runId),
              submission: cand.submission,
            });
          }
        }
      }
    }
    return list;
  }

  review(folder: string, taskId: string, runId?: string): WaitingReviewView | undefined {
    const all = this.reviews(folder).filter((item) => item.binding.taskId === taskId);
    if (runId) return all.find((item) => item.runId === runId);
    return all[0];
  }

  editsFile(folder: string, taskId: string, runId?: string): string | undefined {
    const run = this.getCachedRun(folder, taskId);
    if (!run) return undefined;
    const stores = this.folderStores(folder);
    const chosenId = runId ?? this.review(folder, taskId)?.runId ?? run.candidates[0]?.runId ?? 'run-1';
    return editsFilePath(stores.tasks.directory, taskId, run.multi, chosenId);
  }

  private candidateActivity(folder: string, taskId: string, cand: PersistedCandidateState): string | undefined {
    if (cand.phase === 'running') {
      const local = this.localTurns.get(this.turnKey(folder, taskId, cand.runId));
      const status = local?.session?.currentStatus();
      if (local?.stopping || status === 'cancelling') return 'Stopping';
      if (local && (!local.session || status === 'connecting' || status === 'disconnected')) return 'Connecting';
      return 'Running';
    }
    if (cand.phase === 'rejected') return 'Rejected';
    if (cand.phase === 'stopped') return 'Stopped';
    if (cand.phase === 'no_submission') return 'No Submission';
    if (cand.phase === 'failed') return 'Failed';
    return undefined;
  }

  candidates(folder: string, taskId: string): CandidateRunSnapshot[] | undefined {
    const run = this.getCachedRun(folder, taskId);
    if (!run?.multi) return undefined;
    const stores = this.folderStores(folder);
    const diskMap = this.cachedDiskProgress.get(folder);
    return run.candidates.map((cand) => {
      const local = this.localTurns.get(this.turnKey(folder, taskId, cand.runId));
      const diskProg = diskMap?.get(`${taskId}:${cand.runId}`);
      const editCount = local ? local.editCount : (diskProg?.editCount ?? 0);
      const activeFile = local?.activeFile ?? diskProg?.lastPath;
      const activeAction = local?.activeAction ?? (activeFile ? 'editing' : undefined);
      const localStopping = Boolean(local?.stopping || local?.session?.currentStatus() === 'cancelling');
      return {
        runId: cand.runId,
        label: cand.label,
        agentLabel: cand.agentLabel,
        ...(cand.promptNote ? { promptNote: cand.promptNote } : {}),
        editsFile: editsFilePath(stores.tasks.directory, taskId, run.multi, cand.runId),
        reviewing: cand.phase === 'review',
        running: cand.phase === 'running' && !localStopping,
        canStop: cand.phase === 'running' && !localStopping,
        activity: this.candidateActivity(folder, taskId, cand),
        detail: cand.phase === 'review' ? cand.submission?.summary : cand.detail,
        queuedComments: cand.queuedComments.length,
        ...(activeAction ? { activeAction } : {}),
        ...(activeFile ? { activeFile } : {}),
        ...(editCount > 0 ? { editCount } : {}),
      };
    });
  }

  isNaming(folder: string, taskId: string): boolean {
    const run = this.getCachedRun(folder, taskId);
    if (!run || run.named || run.userRenamed) return false;
    return run.candidates.some((c) => c.phase === 'running') && !run.candidates.some((c) => c.phase === 'review');
  }

  progress(folder: string, taskId: string): TaskLiveProgress | undefined {
    const run = this.getCachedRun(folder, taskId);
    if (!run || run.multi) return undefined;
    const local = this.localTurns.get(this.turnKey(folder, taskId, 'run-1'));
    const diskProg = this.cachedDiskProgress.get(folder)?.get(`${taskId}:run-1`);
    const editCount = local ? local.editCount : (diskProg?.editCount ?? 0);
    const activeFile = local?.activeFile ?? diskProg?.lastPath;
    const activeAction = local?.activeAction ?? (activeFile ? 'editing' : undefined);
    if (!activeFile && editCount === 0) return undefined;
    return {
      ...(activeAction ? { activeAction } : {}),
      ...(activeFile ? { activeFile } : {}),
      editCount,
    };
  }

  queuedCommentCount(folder: string, taskId: string, runId?: string): number {
    const run = this.getCachedRun(folder, taskId);
    if (!run) return 0;
    if (runId) return run.candidates.find((c) => c.runId === runId)?.queuedComments.length ?? 0;
    return run.candidates.reduce((sum, c) => sum + c.queuedComments.length, 0);
  }

  activity(folder: string, taskId: string): string | undefined {
    const run = this.getCachedRun(folder, taskId);
    if (!run) return undefined;
    if (!run.multi) return this.candidateActivity(folder, taskId, run.candidates[0]!);
    const running = run.candidates.filter((c) => c.phase === 'running');
    if (running.length > 0) {
      const acts = running.map((c) => this.candidateActivity(folder, taskId, c));
      if (acts.every((a) => a === 'Stopping')) return 'Stopping';
      if (acts.every((a) => a === 'Connecting')) return 'Connecting';
      return 'Running';
    }
    if (run.candidates.some((c) => c.phase === 'failed')) return 'Failed';
    if (run.candidates.some((c) => c.phase === 'no_submission')) return 'No Submission';
    if (run.candidates.some((c) => c.phase === 'rejected')) return 'Rejected';
    if (run.candidates.some((c) => c.phase === 'stopped')) return 'Stopped';
    return undefined;
  }

  detail(folder: string, taskId: string): string | undefined {
    const run = this.getCachedRun(folder, taskId);
    if (!run) return undefined;
    const waiting = this.review(folder, taskId);
    if (waiting?.submission.summary) return waiting.submission.summary;
    for (const cand of run.candidates) {
      if (cand.detail) return cand.detail;
    }
    return undefined;
  }

  async acceptCandidate(folder: string, taskId: string, runId?: string): Promise<AcceptCandidateResult> {
    const stores = this.folderStores(folder);
    const outcome = await acceptPersistedCandidate({
      folder,
      taskId,
      runSelector: runId,
      tasks: stores.tasks,
      runs: stores.runs,
      log: this.log,
    });
    if (outcome.applied) {
      const siblings = [...this.localTurns.values()].filter((item) => item.folder === folder && item.taskId === taskId);
      for (const sib of siblings) {
        sib.stopping = true;
        sib.abort.abort('stopped');
      }
      await Promise.allSettled(siblings.map((sib) => sib.promise));
      await stores.runs.remove(taskId).catch(() => undefined);
      this.lifecycle.editsApplied?.(folder, taskId, outcome.files, outcome.runId);
      this.lifecycle.candidateEnded?.(folder, taskId);
      return outcome;
    }

    if (outcome.flushedCommentIds.length > 0) {
      this.lifecycle.commentsDispatched?.(folder, taskId, outcome.flushedCommentIds, outcome.runId);
    }
    const run = await stores.runs.load(taskId);
    const cand = run?.candidates.find((c) => c.runId === outcome.runId);
    const binding = await resolveAcpBinding(stores.tasks, taskId);
    if (run && cand) {
      void this.launchLocalTurn(folder, taskId, cand.runId, cand.label, run.multi, binding, outcome.token);
    }
    return outcome;
  }

  async rejectCandidate(folder: string, taskId: string, runId?: string): Promise<{ deleteTask: boolean; rejectedRunId: string }> {
    const stores = this.folderStores(folder);
    const outcome = await rejectPersistedCandidate({
      folder,
      taskId,
      runSelector: runId,
      tasks: stores.tasks,
      runs: stores.runs,
    });
    const local = this.localTurns.get(this.turnKey(folder, taskId, outcome.rejectedRunId));
    if (local) {
      local.stopping = true;
      local.abort.abort();
      await local.promise.catch(() => undefined);
    }
    this.lifecycle.candidateEnded?.(folder, taskId, outcome.rejectedRunId);
    return { deleteTask: outcome.deleteTask, rejectedRunId: outcome.rejectedRunId };
  }

  async submitReviewComment(folder: string, taskId: string, comment: ReviewCommentInput, runId = 'run-1'): Promise<'sent' | 'queued'> {
    const stores = this.folderStores(folder);
    const outcome = await commentOnPersistedCandidate({
      folder,
      taskId,
      runSelector: runId,
      comment,
      isLocallyActive: (rid, tok) => this.isLocalTurnActive(folder, taskId, rid, tok),
      tasks: stores.tasks,
      runs: stores.runs,
    });
    if (outcome.status === 'started') {
      this.log.write('info', 'review.comment.sent', { task: taskId, run: outcome.runId, comments: outcome.commentIds.length });
      this.lifecycle.commentsDispatched?.(folder, taskId, outcome.commentIds, outcome.runId);
      const run = await stores.runs.load(taskId);
      const binding = await resolveAcpBinding(stores.tasks, taskId);
      if (run) {
        void this.launchLocalTurn(folder, taskId, outcome.runId, outcome.label, run.multi, binding, outcome.token);
      }
      return 'sent';
    }
    this.log.write('info', 'review.comment.queued', { task: taskId, run: outcome.runId, queued: outcome.queuedCount });
    return 'queued';
  }

  async removeQueuedComment(folder: string, taskId: string, commentId: string, runId = 'run-1'): Promise<boolean> {
    const stores = this.folderStores(folder);
    const removed = await removePersistedQueuedComment(stores.runs, taskId, commentId, runId);
    if (removed) {
      this.log.write('info', 'review.comment.dequeued', { task: taskId, run: runId });
    }
    return removed;
  }

  async flushQueuedComments(folder: string, taskId: string): Promise<boolean> {
    if (this.closed || !vscode.workspace.isTrusted) return false;
    const stores = this.folderStores(folder);
    const flushed = await flushPersistedQueuedComments({
      folder,
      tasks: stores.tasks,
      runs: stores.runs,
      taskId,
      spawning: false,
      canStart: () => !this.closed && vscode.workspace.isTrusted,
    });
    if (flushed.length === 0) return false;
    const run = await stores.runs.load(taskId);
    const binding = await resolveAcpBinding(stores.tasks, taskId).catch(() => undefined);
    if (!run || !binding) return false;
    for (const item of flushed) {
      const cand = run.candidates.find((c) => c.runId === item.runId);
      if (!cand) continue;
      this.lifecycle.commentsDispatched?.(folder, taskId, item.commentIds, item.runId);
      void this.launchLocalTurn(folder, taskId, item.runId, cand.label, run.multi, binding, item.token);
    }
    return true;
  }

  async startStaleRevision(folder: string, taskId: string, runId: string, expectedSubmissionId: string, failures: EditFailure[]): Promise<boolean> {
    if (this.closed || !vscode.workspace.isTrusted) return false;
    const stores = this.folderStores(folder);
    const outcome = await startStaleRevisionIfReview({
      folder,
      tasks: stores.tasks,
      runs: stores.runs,
      taskId,
      runId,
      expectedSubmissionId,
      failures,
      canStart: () => !this.closed && vscode.workspace.isTrusted,
    });
    if (!outcome.started) return false;
    if (outcome.flushedCommentIds.length > 0) {
      this.lifecycle.commentsDispatched?.(folder, taskId, outcome.flushedCommentIds, runId);
    }
    const run = await stores.runs.load(taskId);
    const cand = run?.candidates.find((c) => c.runId === runId);
    const binding = await resolveAcpBinding(stores.tasks, taskId).catch(() => undefined);
    if (run && cand && binding) {
      void this.launchLocalTurn(folder, taskId, runId, cand.label, run.multi, binding, outcome.token);
    }
    return true;
  }

  async retitle(folder: string, taskId: string, title: string, userInitiated = false): Promise<void> {
    const stores = this.folderStores(folder);
    if (userInitiated) {
      await stores.runs.changeIfExists(taskId, (run) => {
        run.userRenamed = true;
        run.named = true;
        return { save: true, value: true };
      });
    }
    for (const item of this.localTurns.values()) {
      if (item.folder === folder && item.taskId === taskId) {
        item.binding = { ...item.binding, title };
        item.session?.retitle(title);
      }
    }
  }

  async prepareDeletion(folder: string, taskId: string) {
    const tKey = this.taskKey(folder, taskId);
    if (this.deleting.has(tKey)) throw new Error('This task is already being deleted.');
    this.deleting.add(tKey);
    try {
      const stores = this.folderStores(folder);
      await stopPersistedTask(stores.runs, taskId).catch(() => undefined);
      const local = [...this.localTurns.values()].filter((item) => item.folder === folder && item.taskId === taskId);
      for (const item of local) {
        item.stopping = true;
        item.abort.abort();
      }
      await Promise.allSettled(local.map((item) => item.promise));
    } catch (error) {
      this.deleting.delete(tKey);
      throw error;
    }
    return () => this.deleting.delete(tKey);
  }

  async forgetTask(folder: string, taskId: string) {
    const stores = this.folderStores(folder);
    this.lifecycle.candidateEnded?.(folder, taskId);
    await stores.runs.remove(taskId);
    this.cachedRuns.get(folder)?.delete(taskId);
    this.changed();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const active = [...this.localTurns.values()];
    for (const item of active) {
      item.stopping = true;
      item.abort.abort('shutdown');
    }
    await Promise.allSettled(active.map((item) => item.promise));
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}
