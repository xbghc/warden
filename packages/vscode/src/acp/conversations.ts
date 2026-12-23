import * as vscode from 'vscode';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { rm } from 'node:fs/promises';
import {
  AcpSession,
  ApiSession,
  EDIT_INSTRUCTIONS,
  EditSession,
  EditToolServer,
  PlanStore,
  TaskStore,
  acpErrorMessage,
  fileEditStore,
  formatReviewComments,
  resolveAcpBinding,
  validateAcpBinding,
} from '@warden/engine';
import type { AcpProfile, AgentProcessInfo, EditSubmission, EditVerdict, ReviewCommentInput } from '@warden/engine';
import { DiagnosticLog, diagnosticError } from '@warden/shared';
import type { AcpBinding, AcpConfiguration, AcpStatus } from '@warden/shared';
import { readAcpProfiles, readAllowedTools } from './setup.js';

export type TaskRunOutcome = 'stopped' | 'rejected' | 'unsubmitted' | 'failed';

export interface TaskCandidateSpec {
  runId: string;
  label: string;
  agentLabel: string;
  promptNote?: string;
  target: { kind: 'acp'; profileId: string } | { kind: 'anthropic'; model: string };
  fullPrompt: string;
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
  editsApplied?: (folder: string, taskId: string, submission: EditSubmission, runId: string) => void;
  sessionEnded?: (folder: string, taskId: string, runId?: string) => void;
}

type TaskSession = Pick<
  AcpSession,
  'currentStatus' | 'lastError' | 'lastReply' | 'hasOpenTurn' | 'isBusy' | 'retitle' | 'send' | 'cancel' | 'disconnect' | 'close'
> & {
  process(): AgentProcessInfo | undefined;
  connect(profile?: AcpProfile): Promise<void>;
};

interface CandidateRun {
  runId: string;
  label: string;
  agentLabel: string;
  promptNote?: string;
  target: TaskCandidateSpec['target'];
  fullPrompt: string;
  binding: AcpBinding;
  session: TaskSession;
  edits: EditSession;
  editsFile: string;
  tools?: EditToolServer;
  review?: PendingReview;
  queuedComments: ReviewCommentInput[];
  running?: Promise<void>;
  active: boolean;
  stopped: boolean;
  outcome?: TaskRunOutcome;
  error?: string;
  activeAction?: 'inspecting' | 'editing';
  activeFile?: string;
  editCount: number;
}

interface TaskGroup {
  folder: string;
  taskId: string;
  binding: AcpBinding;
  store: TaskStore;
  multi: boolean;
  runs: Map<string, CandidateRun>;
  acceptedRunId?: string;
  named: boolean;
  namedByRunId?: string;
  userRenamed: boolean;
  titleQueue: Promise<void>;
}

/** A submission one candidate agent is waiting on. */
export interface PendingReview {
  binding: AcpBinding;
  runId: string;
  label: string;
  editsFile: string;
  submission: EditSubmission;
  decide(verdict: EditVerdict): void;
}

export interface TaskAgentProcess extends AgentProcessInfo {
  binding: AcpBinding;
  runId: string;
  runLabel: string;
  status: AcpStatus;
}

/**
 * Runs one or more parallel candidate sessions per created task, holds waiting submissions per
 * candidate, and automatically stops sibling candidates as soon as one submission is accepted.
 */
export class AcpConversations {
  private readonly entries = new Map<string, TaskGroup>();
  private readonly opening = new Map<string, Promise<TaskGroup>>();
  private readonly stores = new Map<string, TaskStore>();
  private readonly stopping = new Set<string>();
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
    private readonly client: () => Anthropic = () => {
      throw new Error('The Anthropic API client is unavailable.');
    },
    /** The saved task list changed outside a workbench command. */
    private readonly taskChanged: () => void = () => {},
    /** Why a task cannot run here now, if it cannot. */
    private readonly blocked: (folder: string, taskId: string) => string | undefined = () => undefined,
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

  private key(folder: string, taskId: string) {
    return JSON.stringify([folder, taskId]);
  }

  private profiles(): AcpProfile[] {
    return readAcpProfiles();
  }

  private profile(id: string) {
    const profile = this.profiles().find((row) => row.id === id);
    if (!profile) throw new Error(`ACP agent profile "${id}" does not exist. Configure warden.acpAgents in User settings.`);
    return profile;
  }

  configuration(): AcpConfiguration {
    try {
      const count = this.profiles().length;
      readAllowedTools();
      return count ? { status: 'configured', count } : { status: 'missing' };
    } catch (error) {
      return { status: 'invalid', message: error instanceof Error ? error.message : String(error) };
    }
  }

  private store(folder: string) {
    let store = this.stores.get(folder);
    if (!store) {
      store = new TaskStore(folder, undefined, this.log);
      this.stores.set(folder, store);
    }
    return store;
  }

  private async createCandidate(group: TaskGroup, spec: TaskCandidateSpec, planFile: string, instructions: string): Promise<CandidateRun> {
    const { folder, taskId, store, binding, multi } = group;
    const editsFile =
      !multi && spec.runId === 'run-1'
        ? path.join(store.directory, 'edits', `${taskId}.json`)
        : path.join(store.directory, 'edits', `${taskId}.${spec.runId}.json`);

    const candidate = {
      runId: spec.runId,
      label: spec.label,
      agentLabel: spec.agentLabel,
      ...(spec.promptNote ? { promptNote: spec.promptNote } : {}),
      target: spec.target,
      fullPrompt: spec.fullPrompt,
      binding,
      editsFile,
      queuedComments: [],
      active: true,
      stopped: false,
      editCount: 0,
    } as unknown as CandidateRun;

    const key = this.key(folder, taskId);
    const applyAgentTitle = (newTitle: string, fromSessionInfo = false) => {
      if (this.closed || this.deleting.has(key) || group.userRenamed || group.acceptedRunId) return;
      if (fromSessionInfo && group.named) return;
      if (group.namedByRunId && group.namedByRunId !== candidate.runId) return;
      group.named = true;
      group.namedByRunId = candidate.runId;
      group.titleQueue = group.titleQueue
        .then(async () => {
          if (this.closed || this.deleting.has(key) || group.userRenamed) return;
          const renamed = await store.rename(taskId, newTitle);
          this.retitle(folder, taskId, renamed.title);
          this.taskChanged();
        })
        .catch(this.report);
      return group.titleQueue;
    };

    candidate.edits = new EditSession({
      root: folder,
      planFile,
      store: fileEditStore(editsFile),
      titled: (newTitle) => applyAgentTitle(newTitle),
      editActivity: (event) => {
        candidate.editCount = event.count;
        if (event.action === 'editing') {
          candidate.activeAction = 'editing';
          candidate.activeFile = event.path;
        }
        this.changed();
      },
      review: (submission, signal) =>
        new Promise<EditVerdict>((resolve, reject) => {
          if (signal.aborted || group.acceptedRunId) {
            reject(new Error('The agent stopped waiting.'));
            return;
          }
          if (candidate.queuedComments.length > 0 && !this.blocked(folder, taskId)) {
            const batch = candidate.queuedComments.splice(0);
            this.log.write('info', 'review.comments.flushed', {
              task: taskId,
              run: candidate.runId,
              submission: submission.id,
              comments: batch.length,
            });
            this.lifecycle.submissionReady?.(folder, taskId, submission, candidate.runId);
            this.lifecycle.commentsDispatched?.(
              folder,
              taskId,
              batch.map((item) => item.id),
              candidate.runId,
            );
            this.changed();
            resolve({ decision: 'reject', comment: formatReviewComments(batch) });
            return;
          }
          const settle = () => {
            if (candidate.review?.submission !== submission) return false;
            candidate.review = undefined;
            this.changed();
            return true;
          };
          candidate.review = {
            binding: candidate.binding,
            runId: candidate.runId,
            label: candidate.label,
            editsFile: candidate.editsFile,
            submission,
            decide: (verdict) => {
              if (!settle()) return;
              const pendingQueued = candidate.queuedComments.splice(0);
              if (pendingQueued.length > 0 && (verdict.decision === 'reject' || verdict.decision === 'stale')) {
                this.lifecycle.commentsDispatched?.(
                  folder,
                  taskId,
                  pendingQueued.map((item) => item.id),
                  candidate.runId,
                );
                if (verdict.decision === 'reject') {
                  const merged = [formatReviewComments(pendingQueued), verdict.comment.trim()].filter(Boolean).join('\n\n');
                  resolve({ decision: 'reject', comment: merged });
                } else {
                  const merged = [formatReviewComments(pendingQueued), verdict.comment?.trim() ?? ''].filter(Boolean).join('\n\n');
                  resolve({ decision: 'stale', failures: verdict.failures, ...(merged ? { comment: merged } : {}) });
                }
                return;
              }
              resolve(verdict);
            },
          };
          signal.addEventListener('abort', () => settle() && reject(new Error('The agent stopped waiting.')), { once: true });
          this.lifecycle.submissionReady?.(folder, taskId, submission, candidate.runId);
          this.changed();
        }),
      applied: (submission) => {
        group.acceptedRunId = candidate.runId;
        // Accepting any candidate finishes the task and automatically stops all sibling candidate runs.
        for (const sibling of group.runs.values()) {
          if (sibling.runId === candidate.runId) continue;
          sibling.stopped = true;
          sibling.outcome = 'stopped';
          sibling.error = undefined;
          sibling.queuedComments.length = 0;
          this.lifecycle.sessionEnded?.(folder, taskId, sibling.runId);
          if (sibling.active) void sibling.session.disconnect().catch(() => undefined);
          void rm(sibling.editsFile, { force: true }).catch(() => undefined);
        }
        void rm(candidate.editsFile, { force: true }).catch(() => undefined);
        this.lifecycle.editsApplied?.(folder, taskId, submission, candidate.runId);
        void store
          .markApplied(taskId)
          .catch(this.report)
          .then(() => this.taskChanged());
      },
      log: this.log,
    });

    const validate = async () => {
      if (!vscode.workspace.isTrusted || this.closed) throw new Error('Agent actions are unavailable for this workspace.');
      await validateAcpBinding(store, group.binding);
    };
    const changed = () => this.changed();
    const onFileInspect = (relativePath: string) => {
      if (candidate.activeAction !== 'editing' || candidate.editCount === 0) {
        candidate.activeAction = 'inspecting';
      }
      candidate.activeFile = relativePath;
      this.changed();
    };

    if (spec.target.kind === 'anthropic') {
      candidate.session = new ApiSession({
        binding,
        model: spec.target.model,
        edits: candidate.edits,
        instructions,
        client: this.client,
        validate,
        changed,
        fileActivity: onFileInspect,
        log: this.log,
      });
    } else {
      const tools = await EditToolServer.start(candidate.edits, this.log);
      candidate.tools = tools;
      let warned = false;
      const turnStarted = () => {
        candidate.edits.turnStarted();
        if (tools.connected || warned) return;
        warned = true;
        this.log.write('warn', 'edits.mcp.unconnected', { task: taskId, run: candidate.runId });
        void vscode.window
          .showWarningMessage(
            `Warden: the agent for “${group.binding.title}” has not connected to Warden's edit tools, so it may be unable to propose edits. Check that the agent supports MCP servers passed over ACP.`,
            'Show Output',
          )
          .then((choice) => choice && vscode.commands.executeCommand('warden.showOutput'));
      };
      candidate.session = new AcpSession({
        binding,
        validate,
        tools: { instructions, mcpServers: [tools.descriptor()], turnStarted },
        allowedTools: () => readAllowedTools(),
        changed,
        sessionTitle: (newTitle) => void applyAgentTitle(newTitle, true),
        fileActivity: onFileInspect,
        connectionFailed: this.connectionFailed,
        log: this.log,
        report: (diagnostic) => console.error(diagnostic),
      });
    }
    return candidate;
  }

  private async createGroup(
    folder: string,
    taskId: string,
    prompt: string,
    candidateSpecs?: readonly TaskCandidateSpec[],
    instructions = EDIT_INSTRUCTIONS,
  ): Promise<TaskGroup> {
    const store = this.store(folder);
    const task = await store.task(taskId);
    if (task.status === 'applied') throw new Error('This task is finished. Its edits were applied.');
    const binding = await resolveAcpBinding(store, taskId);
    const planFile = new PlanStore(folder, store.directory, this.log).filePath(task.branch);

    const specs: TaskCandidateSpec[] =
      candidateSpecs && candidateSpecs.length > 0
        ? [...candidateSpecs]
        : [
            task.agent.kind === 'anthropic'
              ? {
                  runId: 'run-1',
                  label: '#1',
                  agentLabel: `Anthropic · ${task.agent.model}`,
                  target: { kind: 'anthropic', model: task.agent.model },
                  fullPrompt: prompt,
                }
              : {
                  runId: 'run-1',
                  label: '#1',
                  agentLabel: 'ACP',
                  target: { kind: 'acp', profileId: '' },
                  fullPrompt: prompt,
                },
          ];

    const multi = Boolean(candidateSpecs && candidateSpecs.length > 0);
    const group: TaskGroup = {
      folder,
      taskId,
      binding,
      store,
      multi,
      runs: new Map(),
      named: false,
      userRenamed: false,
      titleQueue: Promise.resolve(),
    };

    for (const spec of specs) {
      const created = await this.createCandidate(group, spec, planFile, instructions);
      group.runs.set(spec.runId, created);
    }
    return group;
  }

  private async executeCandidate(group: TaskGroup, candidate: CandidateRun, key: string): Promise<void> {
    try {
      if (this.closed || this.deleting.has(key) || candidate.stopped || group.acceptedRunId) {
        candidate.outcome = 'stopped';
        return;
      }
      const blocked = this.blocked(group.folder, group.taskId);
      if (blocked) throw new Error(blocked);

      if (candidate.target.kind === 'anthropic') {
        await candidate.session.connect();
      } else {
        const profileId = candidate.target.profileId || this.defaultProfileId();
        if (!profileId) throw new Error('Connect an agent with Warden: Configure ACP first.');
        await candidate.session.connect(this.profile(profileId));
      }

      if (this.closed || this.deleting.has(key) || candidate.stopped || group.acceptedRunId) {
        candidate.outcome = 'stopped';
        return;
      }
      await candidate.session.send(candidate.fullPrompt);

      if (candidate.stopped || this.deleting.has(key) || this.closed || (group.acceptedRunId && group.acceptedRunId !== candidate.runId)) {
        candidate.outcome = candidate.outcome ?? 'stopped';
      } else if (!candidate.edits.snapshot().finished) {
        candidate.outcome = 'unsubmitted';
        const reply = candidate.session.lastReply().trim();
        candidate.error = reply ? `The agent finished without submitting edits: ${reply.slice(0, 600)}` : 'The agent finished without submitting edits.';
        this.log.write('warn', 'task.turn.no_submission', { task: group.taskId, run: candidate.runId, replied: !!reply });
      }
    } catch (error) {
      if (!candidate.stopped && !this.deleting.has(key) && !this.closed && !group.acceptedRunId) {
        candidate.outcome = 'failed';
        candidate.error = candidate.session.lastError() ?? acpErrorMessage(error);
        this.log.write('error', 'task.turn.failed', { task: group.taskId, run: candidate.runId, ...diagnosticError(error) });
        this.report(error);
      } else if (candidate.stopped || group.acceptedRunId) {
        candidate.outcome = candidate.outcome ?? 'stopped';
        candidate.error = undefined;
      }
    } finally {
      candidate.queuedComments.length = 0;
      this.lifecycle.sessionEnded?.(group.folder, group.taskId, candidate.runId);
      candidate.active = false;
      await candidate.session.close().catch(() => undefined);
      await candidate.tools?.close().catch(() => undefined);
      this.changed();
    }
  }

  /** Starts one or more parallel candidate runs for a newly created task and closes each session when done. */
  start(folder: string, taskId: string, prompt: string, candidateSpecs?: readonly TaskCandidateSpec[], options?: { instructions?: string }): Promise<void> {
    if (this.closed || !vscode.workspace.isTrusted) return Promise.reject(new Error('Open and trust a workspace first.'));
    const key = this.key(folder, taskId);
    if (this.deleting.has(key) || this.entries.has(key) || this.opening.has(key)) return Promise.reject(new Error('This task has already started.'));

    const creating = this.createGroup(folder, taskId, prompt, candidateSpecs, options?.instructions ?? EDIT_INSTRUCTIONS)
      .then((group) => {
        if (this.stopping.has(key) || this.deleting.has(key) || this.closed) {
          for (const run of group.runs.values()) run.stopped = true;
        }
        this.entries.set(key, group);
        return group;
      })
      .finally(() => {
        if (this.opening.get(key) === creating) this.opening.delete(key);
        this.stopping.delete(key);
      });

    this.opening.set(key, creating);
    this.changed();

    return (async () => {
      let group: TaskGroup | undefined;
      try {
        group = await creating;
      } catch (error) {
        this.report(error);
        return;
      }
      const promises: Promise<void>[] = [];
      for (const candidate of group.runs.values()) {
        const p = this.executeCandidate(group, candidate, key);
        candidate.running = p;
        promises.push(p);
      }
      this.changed();
      await Promise.allSettled(promises);
      this.lifecycle.sessionEnded?.(folder, taskId);
      this.changed();
    })();
  }

  /** Stops one candidate run (when `runId` is passed) or every active run of the task. */
  async stop(folder: string, taskId: string, runId?: string) {
    const key = this.key(folder, taskId);
    const group = this.entries.get(key);
    const hasActive =
      this.opening.has(key) || (runId ? Boolean(group?.runs.get(runId)?.active) : Boolean(group && [...group.runs.values()].some((run) => run.active)));
    if (!hasActive) return;

    if (!runId) this.stopping.add(key);
    try {
      await this.opening.get(key)?.catch(() => undefined);
      const current = this.entries.get(key);
      if (!current || this.closed) return;
      const targets = runId ? (current.runs.get(runId) ? [current.runs.get(runId)!] : []) : [...current.runs.values()];
      for (const target of targets) {
        if (!target.active && target.outcome) continue;
        target.stopped = true;
        target.outcome = 'stopped';
        target.error = undefined;
      }
      this.log.write('info', 'task.stop.requested', { task: taskId, ...(runId ? { run: runId } : {}) });
      this.changed();
      await Promise.allSettled(targets.map((target) => (target.active ? target.session.disconnect() : Promise.resolve())));
      await Promise.allSettled(targets.map((target) => target.running?.catch(() => undefined)));
      this.changed();
    } finally {
      if (!runId) this.stopping.delete(key);
    }
  }

  isRunning(folder: string, taskId: string): boolean {
    const key = this.key(folder, taskId);
    if (this.opening.has(key)) return true;
    const group = this.entries.get(key);
    if (!group) return false;
    return [...group.runs.values()].some((run) => run.active && !run.stopped && !run.review);
  }

  hasActiveSession(folder: string, taskId: string, runId?: string): boolean {
    const key = this.key(folder, taskId);
    if (this.opening.has(key)) return true;
    const group = this.entries.get(key);
    if (!group) return false;
    if (runId) {
      const target = group.runs.get(runId);
      return !!target && target.active && !target.stopped;
    }
    return [...group.runs.values()].some((run) => run.active && !run.stopped);
  }

  /** Live task agent processes in this window. */
  processes(): TaskAgentProcess[] {
    const list: TaskAgentProcess[] = [];
    for (const group of this.entries.values()) {
      for (const run of group.runs.values()) {
        const proc = run.session.process();
        if (proc) {
          list.push({
            ...proc,
            binding: group.multi ? { ...group.binding, title: `${group.binding.title} (${run.label})` } : group.binding,
            runId: run.runId,
            runLabel: run.label,
            status: run.session.currentStatus(),
          });
        }
      }
    }
    return list;
  }

  async endProcess(folder: string, taskId: string, pid: number) {
    const group = this.entries.get(this.key(folder, taskId));
    if (!group || this.closed) return;
    const target = [...group.runs.values()].find((run) => run.session.process()?.pid === pid);
    if (!target) return;
    target.stopped = true;
    target.outcome = 'stopped';
    target.error = undefined;
    await target.session.disconnect();
    await target.running?.catch(() => undefined);
    this.changed();
  }

  /** Submissions waiting for the user, across every active task and candidate run. */
  reviews(): PendingReview[] {
    const list: PendingReview[] = [];
    for (const group of this.entries.values()) {
      for (const run of group.runs.values()) {
        if (run.review) list.push(run.review);
      }
    }
    return list;
  }

  review(folder: string, taskId: string, runId?: string): PendingReview | undefined {
    const group = this.entries.get(this.key(folder, taskId));
    if (!group) return undefined;
    if (runId) return group.runs.get(runId)?.review;
    for (const run of group.runs.values()) {
      if (run.review) return run.review;
    }
    return undefined;
  }

  editsFile(folder: string, taskId: string, runId?: string): string | undefined {
    const group = this.entries.get(this.key(folder, taskId));
    if (!group) return undefined;
    if (runId) return group.runs.get(runId)?.editsFile;
    return (this.review(folder, taskId) ?? [...group.runs.values()][0])?.editsFile;
  }

  private candidateActivity(run: CandidateRun): string | undefined {
    if (run.active) {
      const status = run.session.currentStatus();
      if (run.stopped || status === 'cancelling') return 'Stopping';
      if (status === 'connecting' || status === 'disconnected') return 'Connecting';
      if (status === 'running' || status === 'connected') return 'Running';
    }
    if (run.outcome === 'rejected') return 'Rejected';
    if (run.outcome === 'stopped') return 'Stopped';
    if (run.outcome === 'unsubmitted') return 'No Submission';
    if (run.outcome === 'failed') return 'Failed';
    return undefined;
  }

  candidates(folder: string, taskId: string): CandidateRunSnapshot[] | undefined {
    const group = this.entries.get(this.key(folder, taskId));
    if (!group?.multi) return undefined;
    return [...group.runs.values()].map((run) => ({
      runId: run.runId,
      label: run.label,
      agentLabel: run.agentLabel,
      ...(run.promptNote ? { promptNote: run.promptNote } : {}),
      editsFile: run.editsFile,
      reviewing: Boolean(run.review),
      running: run.active && !run.stopped && !run.review,
      canStop: run.active && !run.stopped && run.session.currentStatus() !== 'cancelling',
      activity: this.candidateActivity(run),
      detail: run.review?.submission.summary || run.error,
      queuedComments: run.queuedComments.length,
      ...(run.activeAction ? { activeAction: run.activeAction } : {}),
      ...(run.activeFile ? { activeFile: run.activeFile } : {}),
      ...(run.editCount > 0 ? { editCount: run.editCount } : {}),
    }));
  }

  isNaming(folder: string, taskId: string): boolean {
    const key = this.key(folder, taskId);
    if (this.opening.has(key)) return true;
    const group = this.entries.get(key);
    if (!group || group.named || group.userRenamed) return false;
    return this.isRunning(folder, taskId) && !this.review(folder, taskId);
  }

  progress(folder: string, taskId: string): TaskLiveProgress | undefined {
    const group = this.entries.get(this.key(folder, taskId));
    if (!group || group.multi) return undefined;
    const run = [...group.runs.values()][0];
    if (!run || (!run.activeFile && run.editCount === 0)) return undefined;
    return {
      ...(run.activeAction ? { activeAction: run.activeAction } : {}),
      ...(run.activeFile ? { activeFile: run.activeFile } : {}),
      editCount: run.editCount,
    };
  }

  queuedCommentCount(folder: string, taskId: string, runId?: string): number {
    const group = this.entries.get(this.key(folder, taskId));
    if (!group) return 0;
    if (runId) return group.runs.get(runId)?.queuedComments.length ?? 0;
    let total = 0;
    for (const run of group.runs.values()) total += run.queuedComments.length;
    return total;
  }

  /**
   * Sends an inline diff comment immediately when that candidate's submission is waiting, or queues
   * it on that candidate while its agent is working.
   */
  submitReviewComment(folder: string, taskId: string, comment: ReviewCommentInput, runId = 'run-1'): 'sent' | 'queued' {
    if (!comment.body.trim()) throw new Error('Enter a review comment first.');
    if (!this.hasActiveSession(folder, taskId, runId)) throw new Error('This candidate run is no longer active.');
    const blocked = this.blocked(folder, taskId);
    if (blocked) throw new Error(blocked);
    const group = this.entries.get(this.key(folder, taskId));
    const candidate = group?.runs.get(runId);
    if (!candidate) throw new Error('This candidate run is no longer active.');

    if (candidate.review) {
      const submissionId = candidate.review.submission.id;
      const prior = candidate.queuedComments.splice(0);
      const batch = [...prior, comment];
      this.log.write('info', 'review.comment.sent', { task: taskId, run: runId, submission: submissionId, comments: batch.length });
      this.lifecycle.commentsDispatched?.(
        folder,
        taskId,
        batch.map((item) => item.id),
        runId,
      );
      candidate.review.decide({ decision: 'reject', comment: formatReviewComments(batch) });
      return 'sent';
    }
    candidate.queuedComments.push(comment);
    this.log.write('info', 'review.comment.queued', { task: taskId, run: runId, queued: candidate.queuedComments.length });
    this.changed();
    return 'queued';
  }

  removeQueuedComment(folder: string, taskId: string, commentId: string, runId = 'run-1'): boolean {
    const group = this.entries.get(this.key(folder, taskId));
    const candidate = group?.runs.get(runId);
    if (!candidate) return false;
    const index = candidate.queuedComments.findIndex((item) => item.id === commentId);
    if (index < 0) return false;
    candidate.queuedComments.splice(index, 1);
    this.log.write('info', 'review.comment.dequeued', { task: taskId, run: runId, queued: candidate.queuedComments.length });
    this.changed();
    return true;
  }

  /** Flushes queued comments that waited while a different branch was checked out. */
  flushQueuedComments(folder: string, taskId: string): boolean {
    const group = this.entries.get(this.key(folder, taskId));
    if (!group || this.blocked(folder, taskId)) return false;
    let flushed = false;
    for (const candidate of group.runs.values()) {
      if (!candidate.review || candidate.queuedComments.length === 0) continue;
      const submissionId = candidate.review.submission.id;
      const batch = candidate.queuedComments.splice(0);
      this.log.write('info', 'review.comments.flushed', { task: taskId, run: candidate.runId, submission: submissionId, comments: batch.length });
      this.lifecycle.commentsDispatched?.(
        folder,
        taskId,
        batch.map((item) => item.id),
        candidate.runId,
      );
      candidate.review.decide({ decision: 'reject', comment: formatReviewComments(batch) });
      flushed = true;
    }
    return flushed;
  }

  retitle(folder: string, taskId: string, title: string, userInitiated = false) {
    const group = this.entries.get(this.key(folder, taskId));
    if (!group) return;
    if (userInitiated) {
      group.userRenamed = true;
      group.named = true;
    }
    if (group.binding.title === title) return;
    group.binding = { ...group.binding, title };
    for (const run of group.runs.values()) {
      run.binding = group.binding;
      run.session.retitle(title);
    }
  }

  /**
   * Discards one waiting candidate submission without applying edits or requesting revisions.
   * Returns `deleteTask: true` when no other candidate run on the task remains active or waiting.
   */
  async rejectCandidate(folder: string, taskId: string, runId?: string): Promise<{ deleteTask: boolean; rejectedRunId: string }> {
    const key = this.key(folder, taskId);
    const group = this.entries.get(key);
    const candidate = runId ? group?.runs.get(runId) : [...(group?.runs.values() ?? [])].find((run) => run.review);
    if (!group || !candidate?.review) throw new Error('No submitted edits are waiting for a decision.');

    candidate.stopped = true;
    candidate.outcome = 'rejected';
    candidate.error = undefined;
    candidate.queuedComments.length = 0;
    candidate.review = undefined;
    this.lifecycle.sessionEnded?.(folder, taskId, candidate.runId);
    this.changed();

    await candidate.session.disconnect().catch(() => undefined);
    await candidate.running?.catch(() => undefined);
    await candidate.session.close().catch(() => undefined);
    await candidate.tools?.close().catch(() => undefined);
    await rm(candidate.editsFile, { force: true }).catch(() => undefined);

    const hasRemaining = [...group.runs.values()].some((run) => run.runId !== candidate.runId && ((run.active && !run.stopped) || Boolean(run.review)));
    this.changed();
    return { deleteTask: !hasRemaining, rejectedRunId: candidate.runId };
  }

  async prepareDeletion(folder: string, taskId: string) {
    const key = this.key(folder, taskId);
    if (this.deleting.has(key)) throw new Error('This task is already being deleted.');
    this.deleting.add(key);
    try {
      await this.opening.get(key)?.catch(() => undefined);
      const group = this.entries.get(key);
      if (group) {
        for (const run of group.runs.values()) run.stopped = true;
        await Promise.allSettled([...group.runs.values()].map((run) => run.session.disconnect()));
        await Promise.allSettled([...group.runs.values()].map((run) => run.running?.catch(() => undefined)));
      }
    } catch (error) {
      this.deleting.delete(key);
      throw error;
    }
    return () => this.deleting.delete(key);
  }

  async forgetTask(folder: string, taskId: string) {
    const key = this.key(folder, taskId);
    this.lifecycle.sessionEnded?.(folder, taskId);
    const group = this.entries.get(key);
    if (!group) return;
    await Promise.allSettled(
      [...group.runs.values()].map(async (run) => {
        run.queuedComments.length = 0;
        await run.session.close().catch(() => undefined);
        await run.tools?.close().catch(() => undefined);
        await rm(run.editsFile, { force: true }).catch(() => undefined);
      }),
    );
    this.entries.delete(key);
    this.changed();
  }

  activity(folder: string, taskId: string): string | undefined {
    const key = this.key(folder, taskId);
    if (this.opening.has(key)) return 'Connecting';
    const group = this.entries.get(key);
    if (!group) return undefined;
    const runs = [...group.runs.values()];
    if (runs.length === 1) return this.candidateActivity(runs[0]!);

    const active = runs.filter((run) => run.active);
    if (active.length > 0) {
      if (active.every((run) => run.stopped || run.session.currentStatus() === 'cancelling')) return 'Stopping';
      if (active.every((run) => ['connecting', 'disconnected'].includes(run.session.currentStatus()))) return 'Connecting';
      return 'Running';
    }
    if (runs.some((run) => run.outcome === 'failed')) return 'Failed';
    if (runs.some((run) => run.outcome === 'unsubmitted')) return 'No Submission';
    if (runs.some((run) => run.outcome === 'rejected')) return 'Rejected';
    if (runs.some((run) => run.outcome === 'stopped')) return 'Stopped';
    return undefined;
  }

  detail(folder: string, taskId: string): string | undefined {
    const group = this.entries.get(this.key(folder, taskId));
    if (!group) return undefined;
    const review = this.review(folder, taskId);
    if (review?.submission.summary) return review.submission.summary;
    for (const run of group.runs.values()) {
      if (run.error) return run.error;
    }
    return undefined;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled([...this.opening.values()]);
    await Promise.allSettled(
      [...this.entries.values()].flatMap((group) =>
        [...group.runs.values()].map(async (run) => {
          run.stopped = true;
          await run.session.close().catch(() => undefined);
          await run.tools?.close().catch(() => undefined);
          await run.running?.catch(() => undefined);
        }),
      ),
    );
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}
