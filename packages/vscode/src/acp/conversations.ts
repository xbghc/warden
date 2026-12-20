import * as vscode from 'vscode';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { rm } from 'node:fs/promises';
import { TaskStore } from '@warden/engine';
import { DiagnosticLog, diagnosticError } from '@warden/shared';
import type { AcpBinding, AcpConfiguration, AcpStatus } from '@warden/shared';
import type { AcpProfile, AgentProcessInfo } from './contracts.js';
import { resolveAcpBinding, validateAcpBinding } from './binding.js';
import { readAcpProfiles, readAllowedTools } from './setup.js';
import { AcpSession } from './session.js';
import { acpErrorMessage } from './diagnostics.js';
import { ApiSession } from '../edits/api-session.js';
import { EDIT_INSTRUCTIONS } from '../edits/instructions.js';
import { EditToolServer } from '../edits/mcp.js';
import { formatReviewComments, type ReviewCommentInput } from '../edits/review-comments-format.js';
import { EditSession, fileEditStore, type EditSubmission, type EditVerdict } from '../edits/session.js';

export type TaskRunOutcome = 'stopped' | 'unsubmitted' | 'failed';

export interface ReviewLifecycleHandlers {
  commentsDispatched?: (folder: string, taskId: string, commentIds: string[]) => void;
  submissionReady?: (folder: string, taskId: string, submission: EditSubmission) => void;
  sessionEnded?: (folder: string, taskId: string) => void;
}

interface TaskRun {
  binding: AcpBinding;
  store: TaskStore;
  session: TaskSession;
  api?: { model: string };
  edits: EditSession;
  editsFile: string;
  tools?: EditToolServer;
  review?: PendingReview;
  running?: Promise<void>;
  active: boolean;
  stopped: boolean;
  outcome?: TaskRunOutcome;
  error?: string;
}

type TaskSession = Pick<
  AcpSession,
  'currentStatus' | 'lastError' | 'lastReply' | 'hasOpenTurn' | 'isBusy' | 'retitle' | 'send' | 'cancel' | 'disconnect' | 'close'
> & {
  process(): AgentProcessInfo | undefined;
  connect(profile?: AcpProfile): Promise<void>;
};

/** A submission the agent is waiting on. */
export interface PendingReview {
  binding: AcpBinding;
  submission: EditSubmission;
  decide(verdict: EditVerdict): void;
}

export interface TaskAgentProcess extends AgentProcessInfo {
  binding: AcpBinding;
  status: AcpStatus;
}

/** Runs one turn per created task, holds waiting submissions and ends finished or stopped sessions. */
export class AcpConversations {
  private readonly entries = new Map<string, TaskRun>();
  private readonly opening = new Map<string, Promise<TaskRun>>();
  private readonly stores = new Map<string, TaskStore>();
  private readonly stopping = new Set<string>();
  private readonly deleting = new Set<string>();
  private readonly queuedComments = new Map<string, ReviewCommentInput[]>();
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
        if (event.affectsConfiguration('warden.acpAgents') || event.affectsConfiguration('warden.acpAllowedTools')) this.changed();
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
    if (!profile) throw new Error('This agent profile no longer exists. Configure warden.acpAgents in User settings.');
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

  private async create(folder: string, taskId: string): Promise<TaskRun> {
    const store = this.store(folder);
    const task = await store.task(taskId);
    if (task.status === 'applied') throw new Error('This task is finished. Its edits were applied.');
    const binding = await resolveAcpBinding(store, taskId);
    const entry = {
      binding,
      store,
      editsFile: path.join(store.directory, 'edits', `${taskId}.json`),
      active: true,
      stopped: false,
    } as TaskRun;
    const key = this.key(folder, taskId);
    entry.edits = new EditSession({
      root: folder,
      store: fileEditStore(entry.editsFile),
      // The agent's submit call stays open until the user answers in the workbench, unless inline
      // diff comments were queued while the agent was working and can be flushed immediately.
      review: (submission, signal) =>
        new Promise<EditVerdict>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error('The agent stopped waiting.'));
            return;
          }
          const queued = this.queuedComments.get(key);
          if (queued?.length && !this.blocked(folder, taskId)) {
            const batch = queued.splice(0);
            this.queuedComments.delete(key);
            this.log.write('info', 'review.comments.flushed', { task: taskId, submission: submission.id, comments: batch.length });
            this.lifecycle.submissionReady?.(folder, taskId, submission);
            this.lifecycle.commentsDispatched?.(
              folder,
              taskId,
              batch.map((item) => item.id),
            );
            this.changed();
            resolve({ decision: 'reject', comment: formatReviewComments(batch) });
            return;
          }
          const settle = () => {
            if (entry.review?.submission !== submission) return false;
            entry.review = undefined;
            this.changed();
            return true;
          };
          entry.review = {
            binding: entry.binding,
            submission,
            decide: (verdict) => {
              if (!settle()) return;
              const pendingQueued = this.queuedComments.get(key)?.splice(0) ?? [];
              this.queuedComments.delete(key);
              if (pendingQueued.length && verdict.decision === 'reject') {
                this.lifecycle.commentsDispatched?.(
                  folder,
                  taskId,
                  pendingQueued.map((item) => item.id),
                );
                const merged = [formatReviewComments(pendingQueued), verdict.comment.trim()].filter(Boolean).join('\n\n');
                resolve({ decision: 'reject', comment: merged });
                return;
              }
              resolve(verdict);
            },
          };
          signal.addEventListener('abort', () => settle() && reject(new Error('The agent stopped waiting.')), { once: true });
          this.lifecycle.submissionReady?.(folder, taskId, submission);
          this.changed();
        }),
      applied: () => {
        void store
          .markApplied(taskId)
          .catch(this.report)
          .then(() => this.taskChanged());
      },
      log: this.log,
    });
    const validate = async () => {
      if (!vscode.workspace.isTrusted || this.closed) throw new Error('Agent actions are unavailable for this workspace.');
      await validateAcpBinding(store, binding);
    };
    const changed = () => this.changed();
    if (task.agent.kind === 'anthropic') {
      entry.api = { model: task.agent.model };
      entry.session = new ApiSession({ binding, model: task.agent.model, edits: entry.edits, client: this.client, validate, changed, log: this.log });
    } else {
      const tools = await EditToolServer.start(entry.edits, this.log);
      entry.tools = tools;
      let warned = false;
      const turnStarted = () => {
        entry.edits.turnStarted();
        if (tools.connected || warned) return;
        warned = true;
        this.log.write('warn', 'edits.mcp.unconnected', { task: taskId });
        void vscode.window
          .showWarningMessage(
            `Warden: the agent for “${binding.title}” has not connected to Warden's edit tools, so it may be unable to propose edits. Check that the agent supports MCP servers passed over ACP.`,
            'Show Output',
          )
          .then((choice) => choice && vscode.commands.executeCommand('warden.showOutput'));
      };
      entry.session = new AcpSession({
        binding,
        validate,
        tools: { instructions: EDIT_INSTRUCTIONS, mcpServers: [tools.descriptor()], turnStarted },
        allowedTools: () => readAllowedTools(),
        changed,
        connectionFailed: this.connectionFailed,
        log: this.log,
        report: (diagnostic) => console.error(diagnostic),
      });
    }
    return entry;
  }

  /** Starts a newly created task immediately and closes its agent session once the turn finishes. */
  start(folder: string, taskId: string, prompt: string): Promise<void> {
    if (this.closed || !vscode.workspace.isTrusted) return Promise.reject(new Error('Open and trust a workspace first.'));
    const key = this.key(folder, taskId);
    if (this.deleting.has(key) || this.entries.has(key) || this.opening.has(key)) return Promise.reject(new Error('This task has already started.'));
    let created: TaskRun | undefined;
    let run: Promise<void> | undefined;
    const creating = this.create(folder, taskId)
      .then((entry) => {
        created = entry;
        entry.running = run;
        if (this.stopping.has(key) || this.deleting.has(key) || this.closed) entry.stopped = true;
        this.entries.set(key, entry);
        return entry;
      })
      .finally(() => {
        if (this.opening.get(key) === creating) this.opening.delete(key);
        this.stopping.delete(key);
      });
    this.opening.set(key, creating);
    this.changed();
    run = (async () => {
      try {
        const entry = await creating;
        entry.running = run;
        this.changed();
        if (this.closed || this.deleting.has(key) || entry.stopped) {
          entry.outcome = 'stopped';
          return;
        }
        const blocked = this.blocked(folder, taskId);
        if (blocked) throw new Error(blocked);
        if (entry.api) {
          await entry.session.connect();
        } else {
          const profileId = this.defaultProfileId();
          if (!profileId) throw new Error('Connect an agent with Warden: Configure ACP first.');
          await entry.session.connect(this.profile(profileId));
        }
        if (this.closed || this.deleting.has(key) || entry.stopped) {
          entry.outcome = 'stopped';
          return;
        }
        await entry.session.send(prompt);
        if (entry.stopped || this.deleting.has(key) || this.closed) {
          entry.outcome = 'stopped';
        } else if (!entry.edits.snapshot().finished) {
          entry.outcome = 'unsubmitted';
          const reply = entry.session.lastReply().trim();
          entry.error = reply ? `The agent finished without submitting edits: ${reply.slice(0, 600)}` : 'The agent finished without submitting edits.';
          this.log.write('warn', 'task.turn.no_submission', { task: taskId, replied: !!reply });
        }
      } catch (error) {
        if (created && !created.stopped && !this.deleting.has(key) && !this.closed) {
          created.outcome = 'failed';
          created.error = created.session.lastError() ?? acpErrorMessage(error);
          this.log.write('error', 'task.turn.failed', { task: taskId, ...diagnosticError(error) });
          this.report(error);
        } else if (created?.stopped) {
          created.outcome = 'stopped';
          created.error = undefined;
        }
      } finally {
        this.queuedComments.delete(key);
        this.lifecycle.sessionEnded?.(folder, taskId);
        if (created) {
          created.active = false;
          await created.session.close().catch(() => undefined);
          await created.tools?.close().catch(() => undefined);
          this.changed();
        }
      }
    })();
    return run;
  }

  /** Stops a running task and ends its agent process. A stopped task cannot be resumed. */
  async stop(folder: string, taskId: string) {
    const key = this.key(folder, taskId);
    if (!this.opening.has(key) && !this.entries.get(key)?.active) return;
    this.stopping.add(key);
    try {
      await this.opening.get(key)?.catch(() => undefined);
      const entry = this.entries.get(key);
      if (!entry || this.closed) return;
      entry.stopped = true;
      entry.outcome = 'stopped';
      entry.error = undefined;
      this.log.write('info', 'task.stop.requested', { task: taskId });
      this.changed();
      if (entry.active) await entry.session.disconnect();
      await entry.running?.catch(() => undefined);
      this.changed();
    } finally {
      this.stopping.delete(key);
    }
  }

  isRunning(folder: string, taskId: string): boolean {
    const key = this.key(folder, taskId);
    if (this.opening.has(key)) return true;
    const entry = this.entries.get(key);
    return !!entry && entry.active && !entry.stopped && !entry.review;
  }

  hasActiveSession(folder: string, taskId: string): boolean {
    const key = this.key(folder, taskId);
    if (this.opening.has(key)) return true;
    const entry = this.entries.get(key);
    return !!entry && entry.active && !entry.stopped;
  }

  /** Live task agent processes in this window. */
  processes(): TaskAgentProcess[] {
    return [...this.entries.values()].flatMap((entry) => {
      const process = entry.session.process();
      return process ? [{ ...process, binding: entry.binding, status: entry.session.currentStatus() }] : [];
    });
  }

  async endProcess(folder: string, taskId: string, pid: number) {
    const entry = this.entries.get(this.key(folder, taskId));
    if (!entry || this.closed || entry.session.process()?.pid !== pid) return;
    entry.stopped = true;
    entry.outcome = 'stopped';
    entry.error = undefined;
    await entry.session.disconnect();
    await entry.running?.catch(() => undefined);
    this.changed();
  }

  /** Submissions waiting for the user, across every active task. */
  reviews(): PendingReview[] {
    return [...this.entries.values()].flatMap((entry) => (entry.review ? [entry.review] : []));
  }

  review(folder: string, taskId: string): PendingReview | undefined {
    return this.entries.get(this.key(folder, taskId))?.review;
  }

  queuedCommentCount(folder: string, taskId: string): number {
    return this.queuedComments.get(this.key(folder, taskId))?.length ?? 0;
  }

  /**
   * Sends an inline diff comment immediately when a submission is waiting, or queues it while the
   * agent is working so it flushes automatically when the agent calls `submit` again.
   */
  submitReviewComment(folder: string, taskId: string, comment: ReviewCommentInput): 'sent' | 'queued' {
    if (!comment.body.trim()) throw new Error('Enter a review comment first.');
    if (!this.hasActiveSession(folder, taskId)) throw new Error('This task is no longer running.');
    const blocked = this.blocked(folder, taskId);
    if (blocked) throw new Error(blocked);
    const key = this.key(folder, taskId);
    const entry = this.entries.get(key);
    if (entry?.review) {
      const submissionId = entry.review.submission.id;
      const prior = this.queuedComments.get(key)?.splice(0) ?? [];
      this.queuedComments.delete(key);
      const batch = [...prior, comment];
      this.log.write('info', 'review.comment.sent', { task: taskId, submission: submissionId, comments: batch.length });
      this.lifecycle.commentsDispatched?.(
        folder,
        taskId,
        batch.map((item) => item.id),
      );
      entry.review.decide({ decision: 'reject', comment: formatReviewComments(batch) });
      return 'sent';
    }
    const list = this.queuedComments.get(key) ?? [];
    list.push(comment);
    this.queuedComments.set(key, list);
    this.log.write('info', 'review.comment.queued', { task: taskId, queued: list.length });
    this.changed();
    return 'queued';
  }

  removeQueuedComment(folder: string, taskId: string, commentId: string): boolean {
    const key = this.key(folder, taskId);
    const list = this.queuedComments.get(key);
    if (!list) return false;
    const index = list.findIndex((item) => item.id === commentId);
    if (index < 0) return false;
    list.splice(index, 1);
    if (list.length === 0) this.queuedComments.delete(key);
    this.log.write('info', 'review.comment.dequeued', { task: taskId, queued: list.length });
    this.changed();
    return true;
  }

  /** Flushes queued comments that waited while a different branch was checked out. */
  flushQueuedComments(folder: string, taskId: string): boolean {
    const key = this.key(folder, taskId);
    const entry = this.entries.get(key);
    const queued = this.queuedComments.get(key);
    if (!entry?.review || !queued?.length || this.blocked(folder, taskId)) return false;
    const submissionId = entry.review.submission.id;
    const batch = queued.splice(0);
    this.queuedComments.delete(key);
    this.log.write('info', 'review.comments.flushed', { task: taskId, submission: submissionId, comments: batch.length });
    this.lifecycle.commentsDispatched?.(
      folder,
      taskId,
      batch.map((item) => item.id),
    );
    entry.review.decide({ decision: 'reject', comment: formatReviewComments(batch) });
    return true;
  }

  /** Titles are not part of a binding's identity, so a rename updates live runs in place. */
  retitle(folder: string, taskId: string, title: string) {
    const entry = this.entries.get(this.key(folder, taskId));
    if (!entry || entry.binding.title === title) return;
    entry.binding = { ...entry.binding, title };
    entry.session.retitle(title);
  }

  async prepareDeletion(folder: string, taskId: string) {
    const key = this.key(folder, taskId);
    if (this.deleting.has(key)) throw new Error('This task is already being deleted.');
    this.deleting.add(key);
    try {
      await this.opening.get(key)?.catch(() => undefined);
      const entry = this.entries.get(key);
      if (entry) {
        entry.stopped = true;
        await entry.session.disconnect();
        await entry.running?.catch(() => undefined);
      }
    } catch (error) {
      this.deleting.delete(key);
      throw error;
    }
    return () => this.deleting.delete(key);
  }

  async forgetTask(folder: string, taskId: string) {
    const key = this.key(folder, taskId);
    this.queuedComments.delete(key);
    this.lifecycle.sessionEnded?.(folder, taskId);
    const entry = this.entries.get(key);
    if (!entry) return;
    await entry.session.close();
    await entry.tools?.close();
    await rm(entry.editsFile, { force: true });
    this.entries.delete(key);
    this.changed();
  }

  activity(folder: string, taskId: string): string | undefined {
    const key = this.key(folder, taskId);
    if (this.opening.has(key)) return 'Connecting';
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.active) {
      const status = entry.session.currentStatus();
      if (entry.stopped || status === 'cancelling') return 'Stopping';
      if (status === 'connecting' || status === 'disconnected') return 'Connecting';
      if (status === 'running' || status === 'connected') return 'Running';
    }
    if (entry.outcome === 'stopped') return 'Stopped';
    if (entry.outcome === 'unsubmitted') return 'No Submission';
    if (entry.outcome === 'failed') return 'Failed';
    return undefined;
  }

  detail(folder: string, taskId: string): string | undefined {
    const entry = this.entries.get(this.key(folder, taskId));
    if (!entry) return undefined;
    if (entry.review?.submission.summary) return entry.review.submission.summary;
    return entry.error;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled([...this.opening.values()]);
    await Promise.allSettled(
      [...this.entries.values()].map(async (entry) => {
        entry.stopped = true;
        await entry.session.close();
        await entry.tools?.close();
        await entry.running?.catch(() => undefined);
      }),
    );
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}
