import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import {
  DataDirectoryWatcher,
  PerformanceLog,
  PlanStore,
  ReviewFileWatcher,
  RunStore,
  TaskStore,
  WardenError,
  acpDiagnosticSecrets,
  acpErrorDiagnostic,
  checkedOut,
  editsFilePath,
  previewEdits,
  previewEditsSettled,
  previewSignature,
  readEditList,
  readPlanFileContent,
  resolveMultiRunLabels,
} from '@warden/engine';
import type { EditPreview, MultiRunSlot, PerformanceSpan, PersistedTaskRun } from '@warden/engine';
import {
  DiagnosticLog,
  deriveTaskTitle,
  findNewlyCheckedPlanSteps,
  findTodos,
  formatPlanLabel,
  formatPlanStepPrompt,
  formatTodoPrompt,
  isPlanPath,
  normalizePlanStepKey,
} from '@warden/shared';
import type { Task } from '@warden/shared';
import { AcpConversations } from './acp/conversations.js';
import type { CandidateRunSnapshot, TaskCandidateSpec } from './acp/conversations.js';
import { AcpAgentSetup, readAcpProfiles, readMultiRunAgents } from './acp/setup.js';
import { Documents } from './documents.js';
import type { AgentChannel, AgentProcess, WorkbenchError, WorkbenchState } from './model.js';
import { agentMenu, agentProblem, agentRemedy, processRow } from './agent-menu.js';
import type { AgentMenuAction } from './agent-menu.js';
import { ReviewComments } from './review-comments.js';
import { Sidebar, onBranch } from './sidebar.js';
import { appendInputHistory, sanitizeInputHistory, type TaskPreviewSummary, type WorkbenchClientMessage } from './webview/protocol.js';
import { TodoLens } from './todo-lens.js';

type TaskTarget = string | { id: string } | { task: { id: string }; path?: string } | undefined;

/** Commands that stay usable while no agent is available, so the user can fix that. */
const agentCommands = new Set(['configureAgents', 'checkAgent', 'cancelAgentCheck', 'showOutput', 'toggleMultiRun']);

function targetTaskId(target: TaskTarget): string | undefined {
  if (typeof target === 'string') return target;
  if (target && 'id' in target && typeof target.id === 'string') return target.id;
  if (target && 'task' in target && typeof target.task?.id === 'string') return target.task.id;
  return undefined;
}

/** Normalizes a filesystem path through VS Code's URI rules (lowercasing drive letters on Windows). */
function normalizeFsPath(filePath: string): string {
  const normalized = vscode.Uri.file(path.resolve(filePath)).fsPath;
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isPathInsideDirectory(directory: string, target: string): boolean {
  const rel = path.relative(normalizeFsPath(directory), normalizeFsPath(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * The workbench: an ordered task list for the open folder, stateless persisted submissions shared
 * with the CLI and Neovim, and the user's decision on each submitted edit list. It never edits
 * files itself; an accepted submission is applied atomically from its saved edit list.
 */
export class Workbench {
  private readonly output = vscode.window.createOutputChannel('Warden', { log: true });
  private readonly log = new DiagnosticLog((level, line) => this.output[level](line), { run: randomUUID() }, acpDiagnosticSecrets());
  private readonly performance: PerformanceLog;
  private activation?: PerformanceSpan;
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 20);
  private readonly documents: Documents;
  private readonly reviewComments: ReviewComments;
  private readonly conversations: AcpConversations;
  private readonly agentSetup: AcpAgentSetup;
  private readonly sidebar: Sidebar;
  private readonly todos = new TodoLens(() => this.ready && !!this.store);
  private readonly extensionUri: vscode.Uri;
  private readonly workspaceState: vscode.Memento;
  private readonly errors = new Map<string, WorkbenchError>();
  private readonly contexts = new Map<string, unknown>();
  private multiRunPreference: boolean;
  private viewFace: 'tasks' | 'plan';
  private inputHistory: string[];
  private planInputHistory: string[];
  private readonly planTaskIds = new Set<string>();
  private readonly stepTaskKeys = new Map<string, string>();
  private store?: TaskStore;
  private runs?: RunStore;
  private plans?: PlanStore;
  private dataWatcher?: DataDirectoryWatcher;
  private planMarkdown?: string;
  private tasks: Task[] = [];
  private persistedRuns = new Map<string, PersistedTaskRun>();
  private readonly observedSubmissions = new Map<string, string>();
  private branch: string | null = null;
  private head?: { directory: string; watcher: FSWatcher };
  private readonly reviewWatcher = new ReviewFileWatcher(() => void this.reconcileReviewsWithDisk());
  private readonly reviewPreviewSignatures = new Map<string, string>();
  private readonly endedCandidateKeys = new Set<string>();
  private reconcilingDisk = false;
  private reconcileDiskQueued = false;
  private loading = true;
  private closing = false;
  private reading?: Promise<void>;
  private refreshQueued = false;
  private notified?: string;

  constructor(context: vscode.ExtensionContext, started = performance.now()) {
    this.log.write('info', 'extension.activate', {
      version: context.extension.packageJSON.version,
      vscode: vscode.version,
      platform: process.platform,
      remote: vscode.env.remoteName ?? 'local',
      trusted: vscode.workspace.isTrusted,
    });
    this.performance = new PerformanceLog((line) => this.output.appendLine(line), started);
    this.activation = this.performance.start('activation', undefined, started);
    this.agentSetup = new AcpAgentSetup(
      () => this.folder,
      () => this.render(),
      context.globalState,
      this.performance,
      this.log.child({ component: 'acp.workbench' }),
    );
    this.extensionUri = context.extensionUri;
    this.workspaceState = context.workspaceState;
    this.multiRunPreference = context.workspaceState.get<boolean>('warden.multiRunEnabled', false);
    this.viewFace = context.workspaceState.get<string>('warden.viewFace') === 'plan' ? 'plan' : 'tasks';
    this.inputHistory = sanitizeInputHistory(context.workspaceState.get<unknown>('warden.inputHistory'));
    this.planInputHistory = sanitizeInputHistory(context.workspaceState.get<unknown>('warden.planInputHistory'));
    this.documents = new Documents(context);
    void this.documents.prune().catch((error) => this.log.write('warn', 'review.snapshots.prune.failed', { diagnostic: acpErrorDiagnostic(error) }));
    this.conversations = new AcpConversations(
      () => this.render(),
      (error) => this.log.write('error', 'conversation.failed', { diagnostic: acpErrorDiagnostic(error) }),
      (profile, message) => this.agentSetup.readiness.unavailable(profile, message),
      () => {
        const readiness = this.agentSetup.readiness.snapshot();
        return readiness.status === 'ready' ? readiness.profile?.id : undefined;
      },
      this.log.child({ component: 'acp.task' }),
      // The zero-argument client reads the user's own Anthropic credentials from the environment.
      () => new Anthropic(),
      () => void this.refresh(),
    );
    this.conversations.onReviewLifecycle({
      commentsDispatched: (folder, taskId, ids, runId) => this.reviewComments.markSent(folder, taskId, ids, runId),
      submissionReady: (folder, taskId, submission, runId) => {
        this.observedSubmissions.set(`${taskId}:${runId}`, submission.id);
        this.reviewComments.clearSent(folder, taskId, runId);
        void this.refreshOpenDiffs(folder, taskId, runId);
        void this.syncReviewWatcher();
        this.reviewWatcher.poke();
      },
      editsApplied: () => {
        this.reviewWatcher.poke();
        void this.refresh();
      },
      candidateEnded: (folder, taskId, runId) => {
        this.reviewComments.clearTask(folder, taskId, runId);
        this.documents.releaseTask(folder, taskId, runId);
        void this.syncReviewWatcher();
      },
    });
    this.reviewComments = new ReviewComments(
      this.documents,
      (folder, taskId, runId) => this.canCommentOnTask(folder, taskId, runId),
      (folder, taskId, comment, runId) => this.conversations.submitReviewComment(folder, taskId, comment, runId),
      (folder, taskId, commentId, runId) => this.conversations.removeQueuedComment(folder, taskId, commentId, runId),
    );
    this.sidebar = new Sidebar(
      this.extensionUri,
      () => this.state(),
      () => this.isAgentSetupRequired(this.state()),
      () => this.waitingElsewhere(),
      (task, runId) => this.previewSummary(task, runId),
      (action) => this.handleSidebarAction(action),
      (error) => this.log.write('warn', 'workbench.webview.invalid_message', { diagnostic: acpErrorDiagnostic(error) }),
    );
    this.status.command = 'warden.task.focus';
    context.subscriptions.push(
      this.agentSetup,
      this.documents,
      this.reviewComments,
      this.sidebar,
      this.todos,
      // Only the user's own saved files: a review snapshot is not theirs to implement against.
      vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this.todos),
      this.output,
      this.status,
      vscode.workspace.registerTextDocumentContentProvider('warden-review', this.documents),
      vscode.workspace.onDidCloseTextDocument((doc) => this.documents.remove(doc.uri)),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme === 'file') {
          this.reviewWatcher.poke();
          if (this.plans && isPathInsideDirectory(this.plans.plansDirectory, doc.uri.fsPath)) {
            void this.refresh();
          }
        }
      }),
      vscode.workspace.onDidCreateFiles(() => this.reviewWatcher.poke()),
      vscode.workspace.onDidDeleteFiles(() => this.reviewWatcher.poke()),
      vscode.workspace.onDidRenameFiles(() => this.reviewWatcher.poke()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('warden.agent') && !event.affectsConfiguration('warden.anthropicModel')) return;
        this.log.write('info', 'agent.channel.changed', { channel: this.channel });
        if (this.channel === 'acp') this.agentSetup.start();
        this.render();
      }),
      // Another window or CLI run on the same folder may have changed the task list.
      vscode.window.onDidChangeWindowState((window) => {
        if (window.focused) void this.refresh();
      }),
    );
    const commands: Record<string, (target?: TaskTarget, extra?: string) => unknown> = {
      refresh: () => this.refresh(),
      createTask: () => this.createTask(),
      stopTask: (target) => this.stopTask(target),
      renameTask: (target) => this.renameTask(target),
      deleteTask: (target) => this.deleteTask(target),
      moveTaskUp: (target) => this.moveTaskBy(target, -1),
      moveTaskDown: (target) => this.moveTaskBy(target, 1),
      moveTaskToBranch: (target) => this.moveTaskToBranch(target),
      openDiff: (target, filePath) => this.openDiff(target, filePath),
      acceptEdits: (target) => this.decide(target, true),
      rejectEdits: (target) => this.decide(target, false),
      copyLocation: () => this.documents.copyLocation(),
      showOutput: () => this.output.show(true),
      configureAgents: () => this.configureAgents(),
      toggleMultiRun: () => this.toggleMultiRun(),
      togglePlanView: () => this.setViewFace(this.viewFace === 'plan' ? 'tasks' : 'plan'),
      showPlanView: () => this.setViewFace('plan'),
      showTasksView: () => this.setViewFace('tasks'),
      openPlan: () => this.openPlanInEditor(),
      clearPlan: () => this.clearCurrentPlan(),
      checkAgent: () => (this.conversations.configuration().status === 'configured' ? this.agentSetup.check() : this.configureAgents()),
      cancelAgentCheck: () => this.agentSetup.disconnect(),
    };
    context.subscriptions.push(
      vscode.commands.registerCommand('warden.implementTodo', (uri?: vscode.Uri, line?: number) => this.run('tasks', () => this.implementTodo(uri, line))),
      vscode.commands.registerCommand('warden.submitDiffComment', (reply?: vscode.CommentReply) =>
        this.run('tasks', async () => {
          if (!this.ready) {
            await this.configureAgents();
            return;
          }
          await this.reviewComments.submitReply(reply);
        }),
      ),
      vscode.commands.registerCommand('warden.deleteQueuedDiffComment', (target?: vscode.CommentThread | vscode.Comment | string) =>
        this.run('tasks', async () => {
          await this.reviewComments.deleteQueued(target);
        }),
      ),
    );
    for (const [name, action] of Object.entries(commands))
      context.subscriptions.push(
        vscode.commands.registerCommand(`warden.${name}`, (target?: TaskTarget, extra?: string) => {
          const id = targetTaskId(target);
          return this.run(agentCommands.has(name) ? 'agent' : id ? `task:${id}` : 'tasks', async () => {
            if (!agentCommands.has(name) && !this.ready) {
              await this.configureAgents();
              return;
            }
            return action(target, extra);
          });
        }),
      );
  }

  private get folder() {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }
  // Like agent commands, the channel and model come from User or Remote User settings only: a
  // folder's own settings must not redirect its content to another service.
  private userSetting(key: string) {
    const inspected = vscode.workspace.getConfiguration('warden').inspect<string>(key);
    return inspected?.globalValue ?? inspected?.defaultValue;
  }
  private get channel(): AgentChannel {
    return this.userSetting('agent') === 'anthropic' ? 'anthropic' : 'acp';
  }
  private get model() {
    return this.userSetting('anthropicModel')?.trim() || 'claude-haiku-5-5';
  }
  /** The API channel needs no connection; ACP is ready once its workbench connection is. */
  private get ready() {
    return (
      this.channel === 'anthropic' || (this.conversations.configuration().status === 'configured' && this.agentSetup.readiness.snapshot().status === 'ready')
    );
  }
  private requireStore() {
    if (!this.store) throw new Error('Open a folder first.');
    return this.store;
  }
  private requirePlans() {
    if (!this.plans) throw new Error('Open a folder first.');
    return this.plans;
  }

  private isAgentSetupRequired(state: WorkbenchState): boolean {
    return state.channel === 'acp' && !state.loading && !state.ready && (state.agentConfiguration.status !== 'configured' || !this.agentSetup.connecting);
  }

  private waitingElsewhere(): ReadonlySet<string> {
    const folder = this.store?.folder;
    if (!folder) return new Set();
    const here = new Set(this.tasks.filter((task) => onBranch(task, this.branch)).map((task) => task.id));
    return new Set(
      this.conversations
        .reviews(folder)
        .filter((row) => !here.has(row.binding.taskId))
        .map((row) => row.binding.taskId),
    );
  }

  private configuredMultiRunSlots(): MultiRunSlot[] {
    try {
      return readMultiRunAgents();
    } catch {
      return [];
    }
  }

  private state(): WorkbenchState {
    const folder = this.store?.folder;
    // A submission of another branch's task keeps waiting, but is offered for a decision only on its branch.
    const here = new Set(this.tasks.filter((task) => onBranch(task, this.branch)).map((task) => task.id));
    const reviewing = folder
      ? [...new Set(this.conversations.reviews(folder).flatMap((row) => (here.has(row.binding.taskId) ? [row.binding.taskId] : [])))]
      : [];
    const running: string[] = [];
    const naming: string[] = [];
    const activity: Record<string, string> = {};
    const details: Record<string, string> = {};
    const progress: Record<string, { activeAction?: 'inspecting' | 'editing'; activeFile?: string; editCount: number }> = {};
    const queuedComments: Record<string, number> = {};
    const candidates: Record<string, CandidateRunSnapshot[]> = {};
    const planTasksSet = new Set<string>(this.planTaskIds);
    const stepTasks: Record<string, string> = {};
    for (const [taskId, stepKey] of this.stepTaskKeys) stepTasks[taskId] = stepKey;

    for (const task of this.tasks) {
      if (!folder) continue;
      const persisted = this.persistedRuns.get(task.id);
      if (persisted?.kind === 'plan') planTasksSet.add(task.id);
      if (persisted?.stepKey && !stepTasks[task.id]) stepTasks[task.id] = persisted.stepKey;

      if (this.conversations.isRunning(folder, task.id)) running.push(task.id);
      if (this.conversations.isNaming(folder, task.id)) naming.push(task.id);
      const label = this.conversations.activity(folder, task.id);
      if (label) activity[task.id] = label;
      const detail = this.conversations.detail(folder, task.id);
      if (detail) details[task.id] = detail;
      const live = this.conversations.progress(folder, task.id);
      if (live) progress[task.id] = live;
      const queued = this.conversations.queuedCommentCount(folder, task.id);
      if (queued > 0) queuedComments[task.id] = queued;
      const taskCandidates = this.conversations.candidates(folder, task.id);
      if (taskCandidates) candidates[task.id] = taskCandidates;
    }
    const multiRunCount = this.configuredMultiRunSlots().length;
    const multiRunEnabled = this.multiRunPreference && multiRunCount > 0;
    return {
      folder,
      branch: this.branch,
      loading: this.loading,
      tasks: this.tasks,
      channel: this.channel,
      model: this.model,
      agentConfiguration: this.conversations.configuration(),
      agentReadiness: this.agentSetup.readiness.snapshot(),
      ready: this.ready,
      face: this.viewFace,
      ...(this.planMarkdown ? { planMarkdown: this.planMarkdown } : {}),
      multiRunEnabled,
      multiRunCount,
      ...(this.inputHistory.length > 0 ? { inputHistory: [...this.inputHistory] } : {}),
      ...(this.planInputHistory.length > 0 ? { planInputHistory: [...this.planInputHistory] } : {}),
      ...(planTasksSet.size > 0 ? { planTasks: [...planTasksSet] } : {}),
      ...(Object.keys(stepTasks).length > 0 ? { stepTasks } : {}),
      reviewing,
      running,
      ...(naming.length > 0 ? { naming } : {}),
      activity,
      details,
      ...(Object.keys(progress).length > 0 ? { progress } : {}),
      queuedComments,
      ...(Object.keys(candidates).length > 0 ? { candidates } : {}),
      errors: [...this.errors.values()],
    };
  }

  private publish(key: string, value: unknown) {
    if (this.contexts.get(key) === value) return;
    this.contexts.set(key, value);
    void vscode.commands.executeCommand('setContext', key, value);
  }

  private render() {
    if (this.closing) return;
    const state = this.state();
    this.publish('warden.agentConfiguration', state.agentConfiguration.status);
    this.publish('warden.agentReadiness', state.agentReadiness.status);
    this.publish('warden.agentReady', state.ready);
    this.publish('warden.loading', state.loading);
    this.publish('warden.viewFace', this.viewFace);
    // A connection in progress needs nothing from the user; setup is offered only once it does.
    this.publish('warden.agentSetupRequired', this.isAgentSetupRequired(state));
    if (state.reviewing.length) {
      this.status.text = `$(git-pull-request) Warden: ${state.reviewing.length} to review`;
      this.status.tooltip = 'An agent submitted edits and is waiting for your decision.';
      this.status.show();
    } else this.status.hide();
    void this.sidebar.refresh();
    void this.syncReviewWatcher();
    this.todos.refresh();
    // Nothing in the sidebar shows connection state, so a failure has to announce itself once.
    const problem = state.loading ? undefined : agentProblem(state);
    // The agent's stderr can refine the message of a failure that was already announced.
    const announced = this.notified;
    this.notified = problem;
    if (!problem || announced) return;
    const remedy = agentRemedy(state);
    this.log.write('warn', 'agent.problem.notified', { readiness: state.agentReadiness.status, configuration: state.agentConfiguration.status });
    void Promise.resolve(this.notify(`Warden: ${problem}`, remedy.label, 'Show Output')).then((choice) => {
      if (choice === remedy.label) return this.run('agent', () => this.agentAction(remedy.action));
      if (choice === 'Show Output') this.output.show(true);
    });
  }

  private report(error: unknown, scope: string) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof WardenError ? error.code : undefined;
    this.errors.set(scope, { scope, message, code });
    this.log.write('error', 'workbench.action.failed', { scope, code, diagnostic: acpErrorDiagnostic(error) });
    this.render();
    void vscode.window.showErrorMessage(`Warden: ${message}`);
  }

  /** One failure boundary for every command: the reason is logged, shown, and kept on its card. */
  private async run<T>(scope: string, action: () => T | Promise<T>): Promise<T | undefined> {
    if (this.closing) return;
    this.errors.delete(scope);
    try {
      return await action();
    } catch (error) {
      this.report(error, scope);
    } finally {
      if (!this.closing) await this.refresh();
    }
  }

  private refresh(): Promise<void> {
    if (this.reading) {
      this.refreshQueued = true;
      return this.reading;
    }
    this.reading = (async () => {
      do {
        this.refreshQueued = false;
        try {
          if (this.store && this.runs) {
            const folder = this.store.folder;
            const prevOpenIds = new Set(this.tasks.filter((t) => t.status === 'open').map((t) => t.id));
            this.observe(await checkedOut(folder));
            const [loaded, planMarkdown] = await Promise.all([this.store.load(), this.plans?.read(this.branch)]);
            const nextRuns = new Map<string, PersistedTaskRun>();
            const diskProgress = new Map<string, { editCount: number; lastPath?: string }>();

            await Promise.all(
              loaded.tasks.map(async (task) => {
                if (task.status !== 'open') return;
                const run = await this.runs!.loadReconciled(task.id, (runId, token) =>
                  this.conversations.isLocalTurnActive(folder, task.id, runId, token),
                ).catch(() => undefined);
                if (!run) return;
                nextRuns.set(task.id, run);
                await Promise.all(
                  run.candidates.map(async (cand) => {
                    if (cand.phase === 'running' && !this.conversations.isLocalTurnActive(folder, task.id, cand.runId)) {
                      const list = await readEditList(editsFilePath(this.store!.directory, task.id, run.multi, cand.runId)).catch(() => undefined);
                      if (list && list.records.length > 0) {
                        diskProgress.set(`${task.id}:${cand.runId}`, {
                          editCount: list.records.length,
                          lastPath: list.records.at(-1)?.path,
                        });
                      }
                    }
                  }),
                );
              }),
            );

            this.tasks = loaded.tasks;
            this.persistedRuns = nextRuns;
            this.planMarkdown = planMarkdown;
            this.conversations.syncPersistedState(folder, loaded.tasks, nextRuns, diskProgress);

            const currentOpenIds = new Set(loaded.tasks.filter((t) => t.status === 'open').map((t) => t.id));
            for (const oldId of prevOpenIds) {
              if (!currentOpenIds.has(oldId)) {
                void this.closeReviewDiffTabs(folder, oldId);
                this.reviewComments.clearTask(folder, oldId);
                this.documents.releaseTask(folder, oldId);
              }
            }

            let sawNewReviewSubmission = false;
            for (const [taskId, run] of nextRuns) {
              for (const cand of run.candidates) {
                const subKey = `${taskId}:${cand.runId}`;
                this.reviewComments.syncQueued(folder, taskId, cand.runId, new Set(cand.queuedComments.map((item) => item.id)));
                if (cand.phase === 'review' && cand.submission) {
                  this.endedCandidateKeys.delete(subKey);
                  const prevSubId = this.observedSubmissions.get(subKey);
                  if (prevSubId !== cand.submission.id) {
                    this.observedSubmissions.set(subKey, cand.submission.id);
                    this.reviewComments.clearSent(folder, taskId, cand.runId);
                    void this.refreshOpenDiffs(folder, taskId, cand.runId);
                    sawNewReviewSubmission = true;
                  }
                } else if (cand.phase === 'running') {
                  this.endedCandidateKeys.delete(subKey);
                } else if (run.multi && !this.endedCandidateKeys.has(subKey)) {
                  this.endedCandidateKeys.add(subKey);
                  void this.closeReviewDiffTabs(folder, taskId, cand.runId);
                  this.reviewComments.clearTask(folder, taskId, cand.runId);
                  this.documents.releaseTask(folder, taskId, cand.runId);
                }
              }
            }
            if (sawNewReviewSubmission && !this.loading) {
              void this.syncReviewWatcher();
              this.reviewWatcher.poke();
            }

            if (this.ready) {
              for (const task of this.tasks) {
                if (task.status === 'open' && onBranch(task, this.branch)) {
                  const run = nextRuns.get(task.id);
                  if (run?.candidates.some((c) => c.phase === 'review' && c.queuedComments.length > 0)) {
                    void this.conversations.flushQueuedComments(folder, task.id);
                  }
                }
              }
            }
          }
          this.errors.delete('load');
        } catch (error) {
          this.tasks = [];
          this.persistedRuns.clear();
          this.errors.set('load', {
            scope: 'load',
            message: error instanceof Error ? error.message : String(error),
            code: error instanceof WardenError ? error.code : undefined,
          });
          this.log.write('error', 'tasks.load.failed', { diagnostic: acpErrorDiagnostic(error) });
        }
      } while (this.refreshQueued && !this.closing);

      this.reading = undefined;
      this.render();
    })();
    return this.reading;
  }

  /** Follows checkouts. Git replaces HEAD by renaming, so the directory is watched, not the file. */
  private observe({ branch, gitDirectory }: Awaited<ReturnType<typeof checkedOut>>) {
    const branchChanged = branch !== this.branch;
    if (branchChanged) this.log.write('info', 'branch.changed', { from: this.branch, to: branch });
    this.branch = branch;
    if (branchChanged && !this.loading) void this.syncReviewWatcher();
    if (this.head?.directory === gitDirectory) return;
    this.head?.watcher.close();
    this.head = undefined;
    if (!gitDirectory || this.closing) return;
    try {
      const watcher = watch(gitDirectory, (_event, name) => {
        if (name === 'HEAD') void this.refresh();
      });
      // A watcher that fails leaves the refresh on window focus; the next read tries to watch again.
      watcher.on('error', (error) => {
        this.log.write('warn', 'branch.watch.failed', { diagnostic: acpErrorDiagnostic(error) });
        watcher.close();
        if (this.head?.watcher === watcher) this.head = undefined;
      });
      this.head = { directory: gitDirectory, watcher };
    } catch (error) {
      this.log.write('warn', 'branch.watch.failed', { diagnostic: acpErrorDiagnostic(error) });
    }
  }

  /** Why a task cannot continue here: the agent reads, and accepting writes, the checked-out files. */
  private elsewhere(task: Task | undefined) {
    return task && !onBranch(task, this.branch) ? `Check out ${task.branch} to continue this task, or move the task to the current branch.` : undefined;
  }

  async initialize() {
    const span = this.activation ?? this.performance.start('activation');
    this.activation = undefined;
    const folder = this.folder;
    if (folder) {
      this.store = new TaskStore(folder, undefined, this.log);
      this.runs = new RunStore(folder, this.store.directory, this.log);
      this.plans = new PlanStore(folder, this.store.directory, this.log);
      this.dataWatcher = new DataDirectoryWatcher(this.store.directory, () => void this.refresh());
      await this.dataWatcher.start();
    }
    this.log.write('info', 'workbench.open', { folder: !!folder, directory: this.store?.directory, channel: this.channel });
    await this.refresh();
    this.loading = false;
    if (this.channel === 'acp') this.agentSetup.start();
    this.render();
    span.end(this.errors.size ? 'error' : 'ok');
  }

  // Native prompts are the only steps a packaged-host test cannot answer, so they are replaceable there.
  private ask(options: vscode.InputBoxOptions): Thenable<string | undefined> {
    return vscode.window.showInputBox(options);
  }
  private async confirm(message: string, detail: string, action: string) {
    return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
  }
  private notify(message: string, ...actions: string[]): Thenable<string | undefined> {
    return vscode.window.showErrorMessage(message, ...actions);
  }

  private async handleSidebarAction(action: WorkbenchClientMessage) {
    if (action.type === 'configure-acp') {
      await this.run('agent', () => this.configureAgents());
      return;
    }
    if (action.type === 'toggle-multi-run') {
      await this.run('tasks', () => this.toggleMultiRun());
      return;
    }
    if (!this.ready) {
      if (action.type === 'create-task' || action.type === 'create-plan-task') {
        this.sidebar.post({ type: 'task-create-failed', requestId: action.requestId });
      }
      await this.run('agent', () => this.configureAgents());
      return;
    }
    const taskScope = (taskId: string, runId?: string) => (runId ? `task:${taskId}:${runId}` : `task:${taskId}`);
    switch (action.type) {
      case 'create-task': {
        const created = await this.run('tasks', () => this.startTaskFromPrompt(action.prompt));
        this.sidebar.post({ type: created ? 'task-created' : 'task-create-failed', requestId: action.requestId });
        return;
      }
      case 'create-plan-task': {
        const created = await this.run('tasks', () => this.startTaskFromPrompt(action.prompt, { isPlanTask: true }));
        this.sidebar.post({ type: created ? 'task-created' : 'task-create-failed', requestId: action.requestId });
        return;
      }
      case 'start-plan-step':
        await this.run('tasks', () => this.startPlanStep(action.stepText));
        return;
      case 'open-plan-editor':
        await this.run('tasks', () => this.openPlanInEditor());
        return;
      case 'clear-plan':
        await this.run('tasks', () => this.clearCurrentPlan());
        return;
      case 'stop-task':
        await this.run(taskScope(action.taskId, action.runId), () => this.stopTask(action.taskId, action.runId));
        return;
      case 'accept-edits':
        await this.run(taskScope(action.taskId, action.runId), () => this.decide(action.taskId, true, action.runId));
        return;
      case 'reject-edits':
        await this.run(taskScope(action.taskId, action.runId), () => this.decide(action.taskId, false, action.runId));
        return;
      case 'open-diff':
        await this.run(taskScope(action.taskId, action.runId), () => this.openDiff(action.taskId, action.path, action.runId));
        return;
      case 'delete-task':
        await this.run(`task:${action.taskId}`, () => this.deleteTask(action.taskId));
        return;
      case 'rename-task':
        await this.run(`task:${action.taskId}`, () => this.renameTask(action.taskId));
        return;
      case 'move-task':
        await this.run(`task:${action.taskId}`, () => this.moveTaskBy(action.taskId, action.offset));
        return;
      case 'move-task-to-branch':
        await this.run(`task:${action.taskId}`, () => this.moveTaskToBranch(action.taskId));
        return;
    }
  }

  /** Offers what the current state allows; without a profile that is the profile settings and the example. */
  private async configureAgents() {
    const picked = await vscode.window.showQuickPick(this.agentRows(), { title: 'Warden Agent' });
    if (picked) await this.agentAction(picked.action);
  }
  private agentRows() {
    return agentMenu(this.state(), this.agentProcesses());
  }

  private async agentAction(action: AgentMenuAction) {
    const setting = (key: string) => vscode.commands.executeCommand('workbench.action.openSettings', key);
    switch (action) {
      case 'connect':
      case 'authenticate':
        return this.agentSetup.check();
      case 'cancel':
      case 'disconnect':
        return this.agentSetup.disconnect();
      case 'profiles':
        return setting('warden.acpAgents');
      case 'allowedTools':
        return setting('warden.acpAllowedTools');
      case 'multiRun':
        return setting('warden.multiRunAgents');
      case 'channel':
        return setting('warden.agent');
      case 'model':
        return setting('warden.anthropicModel');
      case 'example':
        return vscode.commands.executeCommand('vscode.open', vscode.Uri.joinPath(this.extensionUri, 'examples', 'acp-agents.jsonc'));
      case 'processes':
        return this.pickAgentProcess();
      case 'output':
        return this.output.show(true);
    }
  }

  /** Lists only this window's live processes; other windows and CLI runs own and end their own agents. */
  private async pickAgentProcess() {
    const picked = await vscode.window.showQuickPick(
      this.agentProcesses().map((process) => ({ ...processRow(process), process })),
      { title: 'End Agent Process', placeHolder: 'Agent processes started by Warden in this window' },
    );
    if (picked) await this.endAgentProcess(picked.process);
  }

  private async pickTask(target: TaskTarget, placeholder: string, candidates = this.tasks) {
    const id = targetTaskId(target);
    if (id) return this.tasks.find((task) => task.id === id);
    if (candidates.length < 2) return candidates[0];
    const picked = await vscode.window.showQuickPick(
      candidates.map((task) => ({ label: task.title, description: task.status === 'applied' ? 'Applied' : undefined, task })),
      { placeHolder: placeholder },
    );
    return picked?.task;
  }

  private async toggleMultiRun() {
    const slots = readMultiRunAgents();
    if (slots.length === 0) {
      this.multiRunPreference = false;
      await this.workspaceState.update('warden.multiRunEnabled', false);
      this.render();
      await vscode.commands.executeCommand('workbench.action.openSettings', 'warden.multiRunAgents');
      void vscode.window.showInformationMessage('Warden: add entries to warden.multiRunAgents in User settings to run multiple candidate agents per task.');
      return;
    }
    this.multiRunPreference = !this.multiRunPreference;
    await this.workspaceState.update('warden.multiRunEnabled', this.multiRunPreference);
    this.log.write('info', 'multirun.toggled', { enabled: this.multiRunPreference, count: slots.length });
    this.render();
  }

  private buildMultiRunSpecs(): TaskCandidateSpec[] | undefined {
    if (!this.multiRunPreference) return undefined;
    const slots = readMultiRunAgents();
    if (slots.length === 0) return undefined;
    const profiles = slots.some((slot) => slot.agent !== 'anthropic') ? readAcpProfiles() : [];
    const profileMap = new Map(profiles.map((profile) => [profile.id, profile]));
    const labels = resolveMultiRunLabels(slots);
    return slots.map((slot, index) => {
      const runId = `run-${index + 1}`;
      const label = labels[index]!;
      if (slot.agent === 'anthropic') {
        const model = slot.model ?? this.model;
        return {
          runId,
          label,
          agentLabel: `Anthropic · ${model}`,
          ...(slot.prompt ? { promptNote: slot.prompt } : {}),
          target: { kind: 'anthropic', model },
        };
      }
      const profile = profileMap.get(slot.agent);
      if (!profile) {
        throw new Error(`Multi-Run entry #${index + 1} references unknown ACP profile "${slot.agent}". Configure it in warden.acpAgents.`);
      }
      return {
        runId,
        label,
        agentLabel: profile.label,
        ...(slot.prompt ? { promptNote: slot.prompt } : {}),
        target: { kind: 'acp', profileId: profile.id },
      };
    });
  }

  private async setViewFace(next: 'tasks' | 'plan') {
    if (this.viewFace === next) return;
    this.viewFace = next;
    await this.workspaceState.update('warden.viewFace', next);
    this.log.write('info', 'workbench.face.switched', { face: next });
    this.render();
  }

  private async openPlanInEditor() {
    const plans = this.requirePlans();
    const { branch } = await checkedOut(plans.folder);
    const file = await plans.ensureFile(branch);
    await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
  }

  private async clearCurrentPlan() {
    const plans = this.requirePlans();
    const { branch } = await checkedOut(plans.folder);
    const existing = await plans.read(branch);
    if (!existing) return;
    const label = branch ? `branch “${branch}”` : 'this folder';
    if (!(await this.confirm(`Clear plan on ${label}?`, 'The saved branch planning document is removed. Your project files are not changed.', 'Clear Plan'))) {
      return;
    }
    await plans.clear(branch);
    await this.refresh();
  }

  private async startPlanStep(stepText: string) {
    const cleaned = stepText.trim();
    if (!cleaned) return;
    const prompt = formatPlanStepPrompt(cleaned);
    await this.startTaskFromPrompt(prompt, { stepKey: normalizePlanStepKey(cleaned), recordHistory: false });
  }

  private async startTaskFromPrompt(
    rawPrompt: string,
    options?: { isPlanTask?: boolean; stepKey?: string; recordHistory?: boolean },
  ): Promise<Task | undefined> {
    const prompt = rawPrompt.trim();
    if (!prompt) return undefined;
    const store = this.requireStore();
    const specs = this.buildMultiRunSpecs();
    const title = deriveTaskTitle(prompt);
    const allAnthropic = specs?.length && specs.every((spec) => spec.target.kind === 'anthropic');
    const agent = allAnthropic
      ? { kind: 'anthropic' as const, model: (specs![0]!.target as { kind: 'anthropic'; model: string }).model }
      : !specs && this.channel === 'anthropic'
        ? { kind: 'anthropic' as const, model: this.model }
        : { kind: 'acp' as const };
    const task = await store.create({
      title,
      agent,
      branch: (await checkedOut(store.folder)).branch,
    });
    if (options?.isPlanTask) {
      this.planTaskIds.add(task.id);
      if (options.recordHistory !== false) {
        this.planInputHistory = appendInputHistory(this.planInputHistory, prompt);
        void this.workspaceState.update('warden.planInputHistory', this.planInputHistory);
      }
    } else if (options?.recordHistory !== false) {
      this.inputHistory = appendInputHistory(this.inputHistory, prompt);
      void this.workspaceState.update('warden.inputHistory', this.inputHistory);
    }
    if (options?.stepKey) {
      this.stepTaskKeys.set(task.id, options.stepKey);
    }
    await this.conversations.start(store.folder, task.id, prompt, specs, {
      isPlanTask: options?.isPlanTask,
      stepKey: options?.stepKey,
    });
    await this.refresh();
    return task;
  }

  private async createTask() {
    const input = await this.ask({ title: 'New Task', prompt: 'What should change?', ignoreFocusOut: true });
    if (!input?.trim()) return;
    await this.startTaskFromPrompt(input);
  }

  /** Clicking Implement with Warden focuses the sidebar composer and pre-fills the TODO prompt. */
  private async implementTodo(uri?: vscode.Uri, line?: number) {
    const store = this.requireStore();
    if (!this.ready) return this.configureAgents();
    const editor = vscode.window.activeTextEditor;
    const target = uri ?? editor?.document.uri;
    if (!target) throw new Error('Open the file that holds the TODO first.');
    const document = await vscode.workspace.openTextDocument(target);
    // The lens may be older than the text; read the comment as it is now.
    const todos = findTodos(document.getText());
    const at = line ?? editor?.selection.active.line;
    const todo = todos.find((row) => row.line === at);
    if (!todo) throw new Error('There is no TODO on this line any more.');
    const relative = path.relative(store.folder, target.fsPath).split(path.sep).join('/');
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('This file is outside the folder Warden works in.');
    const prompt = formatTodoPrompt({
      marker: todo.marker,
      relativePath: relative,
      line: todo.line,
      lineText: document.lineAt(todo.line).text,
      dirty: document.isDirty,
    });
    this.log.write('info', 'todo.composer.prefilled', { path: relative, line: todo.line + 1, unsaved: document.isDirty });
    if (this.viewFace !== 'tasks') await this.setViewFace('tasks');
    await this.sidebar.prefillComposer(prompt);
  }

  private async stopTask(target?: TaskTarget, runId?: string) {
    const folder = this.requireStore().folder;
    const active = this.tasks.filter((task) => this.conversations.hasStoppableRun(folder, task.id, runId));
    const task = await this.pickTask(target, 'Stop which running task?', active);
    if (!task || !this.conversations.hasStoppableRun(folder, task.id, runId)) return;
    await this.conversations.stop(folder, task.id, runId);
  }

  private async renameTask(target?: TaskTarget) {
    const store = this.requireStore();
    const task = await this.pickTask(target, 'Rename which task?');
    if (!task) return;
    const title = await this.ask({ title: 'Rename Task', value: task.title, ignoreFocusOut: true });
    if (!title?.trim() || title.trim() === task.title) return;
    const renamed = await store.rename(task.id, title);
    await this.conversations.retitle(store.folder, task.id, renamed.title, true);
  }

  private clearTaskErrors(taskId: string) {
    this.errors.delete(`task:${taskId}`);
    for (const key of this.errors.keys()) {
      if (key.startsWith(`task:${taskId}:`)) this.errors.delete(key);
    }
  }

  private async removeTaskImmediately(taskId: string) {
    const store = this.requireStore();
    // Any running turn must be stopped first, or a late submit could still write run state.
    const release = await this.conversations.prepareDeletion(store.folder, taskId);
    try {
      await this.closeReviewDiffTabs(store.folder, taskId);
      await store.remove(taskId).catch((error) => {
        if (!(error instanceof WardenError && error.code === 'task_not_found')) throw error;
      });
      this.planTaskIds.delete(taskId);
      this.stepTaskKeys.delete(taskId);
      this.clearTaskErrors(taskId);
      await this.conversations.forgetTask(store.folder, taskId);
    } finally {
      release();
    }
  }

  private async closeReviewDiffTabs(folder: string, taskId: string, runId?: string) {
    const tabsToClose: vscode.Tab[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        const uris = input instanceof vscode.TabInputTextDiff ? [input.modified] : input instanceof vscode.TabInputText ? [input.uri] : [];
        for (const uri of uris) {
          const snap = uri.scheme === 'warden-review' ? this.documents.peek(uri) : undefined;
          if (snap?.folder === folder && snap.taskId === taskId && (runId === undefined || (snap.runId ?? 'run-1') === runId)) {
            tabsToClose.push(tab);
            break;
          }
        }
      }
    }
    if (tabsToClose.length > 0) {
      await vscode.window.tabGroups.close(tabsToClose, true);
    }
  }

  private async deleteTask(target?: TaskTarget) {
    this.requireStore();
    const task = await this.pickTask(target, 'Delete which task?');
    if (!task) return;
    const remove = 'Delete Task';
    const detail = 'Any running agent is stopped and any edits it has proposed are discarded. Your files are not changed.';
    if (!(await this.confirm(`Delete “${task.title}”?`, detail, remove))) return;
    await this.removeTaskImmediately(task.id);
  }

  private async moveTaskBy(target: TaskTarget, offset: -1 | 1) {
    const task = await this.pickTask(target, 'Move which task?');
    if (!task) return;
    // A task moves among the rows shown beside it: its own branch group, or the checked-out list.
    const here = onBranch(task, this.branch);
    const rows = this.tasks.filter((row) => (here ? onBranch(row, this.branch) : row.branch === task.branch));
    const index = rows.indexOf(task);
    const nextIndex = index + offset;
    if (index < 0 || nextIndex < 0 || nextIndex >= rows.length) return;
    // Moving down places the task before the row after its new neighbour.
    await this.requireStore().move(task.id, (offset < 0 ? rows[nextIndex] : rows[nextIndex + 1])?.id ?? null);
  }

  /** A branch can be renamed, merged or deleted; its unfinished tasks then continue where the user is. */
  private async moveTaskToBranch(target?: TaskTarget) {
    const store = this.requireStore();
    const { branch } = await checkedOut(store.folder);
    const task = await this.pickTask(
      target,
      'Move which task to the current branch?',
      this.tasks.filter((row) => !onBranch(row, branch)),
    );
    if (!task || onBranch(task, branch)) return;
    // Re-check the moved edit list against the current branch's files and repair any stale anchors.
    await store.setBranch(task.id, branch);
    this.log.write('info', 'task.branch.moved', { task: task.id, from: task.branch, to: branch });
    this.reviewWatcher.poke();
  }

  private editsFile(taskId: string, runId?: string) {
    const store = this.requireStore();
    return this.conversations.editsFile(store.folder, taskId, runId) ?? editsFilePath(store.directory, taskId, false, 'run-1');
  }

  private planFileForTask(task: Task): string {
    return this.requirePlans().filePath(task.branch);
  }

  private async preview(task: Task, runId?: string) {
    const list = await readEditList(this.editsFile(task.id, runId));
    return list ? previewEdits(this.requireStore().folder, list, { planFile: this.planFileForTask(task) }) : { files: [], failures: [] };
  }

  private async previewSummary(task: Task, runId?: string): Promise<TaskPreviewSummary> {
    try {
      const preview = await this.preview(task, runId);
      const review = this.store ? this.conversations.review(this.store.folder, task.id, runId) : undefined;
      if (review && preview.failures.length === 0 && !this.reviewPreviewSignatures.has(review.submission.id)) {
        this.reviewPreviewSignatures.set(review.submission.id, previewSignature(preview));
      }
      const planEntry = preview.files.find((file) => isPlanPath(file.path));
      const checkedPlanSteps = planEntry ? [...findNewlyCheckedPlanSteps(planEntry.original, planEntry.proposed)] : [];
      return {
        notices: preview.failures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}`),
        files: preview.files.map((file) => ({ path: file.path, create: file.original === undefined })),
        ...(checkedPlanSteps.length > 0 ? { checkedPlanSteps } : {}),
      };
    } catch (error) {
      this.log.write('error', 'edits.preview.failed', { task: task.id, ...(runId ? { run: runId } : {}), diagnostic: acpErrorDiagnostic(error) });
      return { notices: [error instanceof Error ? error.message : String(error)], files: [] };
    }
  }

  private async syncReviewWatcher(): Promise<void> {
    if (this.closing || !this.store) return;
    const folder = this.store.folder;
    const paths = new Set<string>();
    const planFiles = new Set<string>();
    const tasksById = new Map(this.tasks.map((task) => [task.id, task]));
    for (const review of this.conversations.reviews(folder)) {
      const task = tasksById.get(review.binding.taskId);
      if (!task || !onBranch(task, this.branch)) continue;
      const list = await readEditList(review.editsFile).catch(() => undefined);
      if (!list) continue;
      for (const record of list.records) {
        paths.add(record.path);
        if (isPlanPath(record.path) && this.plans) {
          planFiles.add(this.plans.filePath(task.branch));
        }
      }
    }
    await this.reviewWatcher.sync(folder, paths, { planFiles });
  }

  /**
   * When saved files on disk change under the checked-out branch, automatically launches a
   * stateless revision turn for any conflicted waiting submission, or refreshes open diff snapshots
   * in place when the external change touches non-conflicting lines.
   */
  private async reconcileReviewsWithDisk(): Promise<void> {
    if (this.closing || !this.store) return;
    if (this.reconcilingDisk) {
      this.reconcileDiskQueued = true;
      return;
    }
    this.reconcilingDisk = true;
    try {
      const folder = this.store.folder;
      const headNow = await checkedOut(folder);
      this.observe(headNow);
      const activeBranch = headNow.branch;
      const tasksById = new Map(this.tasks.map((task) => [task.id, task]));
      const activeReviews = this.conversations.reviews(folder);
      const liveIds = new Set(activeReviews.map((row) => row.submission.id));
      for (const subId of this.reviewPreviewSignatures.keys()) {
        if (!liveIds.has(subId)) this.reviewPreviewSignatures.delete(subId);
      }
      await this.syncReviewWatcher();

      let needsRender = false;
      for (const review of activeReviews) {
        if (this.closing) return;
        const task = tasksById.get(review.binding.taskId);
        if (task?.status !== 'open' || !onBranch(task, activeBranch)) continue;
        if (this.conversations.review(folder, task.id, review.runId)?.submission.id !== review.submission.id) continue;

        const list = await readEditList(review.editsFile).catch(() => undefined);
        if (!list || list.records.length === 0) continue;
        const preview = await previewEditsSettled(folder, list, 60, { planFile: this.planFileForTask(task) });

        // Re-check checked-out branch after async reads so an in-progress git checkout never triggers false re-proposal.
        const headAfter = await checkedOut(folder);
        if (headAfter.branch !== activeBranch || !onBranch(task, headAfter.branch)) {
          this.observe(headAfter);
          continue;
        }
        const stillWaiting = this.conversations.review(folder, task.id, review.runId);
        if (!stillWaiting || stillWaiting.submission.id !== review.submission.id) continue;

        if (preview.failures.length > 0) {
          if (!this.ready) continue;
          this.reviewPreviewSignatures.delete(review.submission.id);
          const started = await this.conversations.startStaleRevision(folder, task.id, review.runId, review.submission.id, preview.failures);
          if (started) {
            this.log.write('info', 'review.auto_repropose.conflict', {
              task: task.id,
              run: review.runId,
              submission: review.submission.id,
              failed: preview.failures.map((row) => row.id).join(','),
            });
            needsRender = true;
          }
          continue;
        }

        const sig = previewSignature(preview);
        const prevSig = this.reviewPreviewSignatures.get(review.submission.id);
        this.reviewPreviewSignatures.set(review.submission.id, sig);
        if (prevSig !== undefined && prevSig !== sig) {
          this.log.write('info', 'review.diff.refreshed_on_disk_change', {
            task: task.id,
            run: review.runId,
            submission: review.submission.id,
          });
          await this.refreshOpenDiffs(folder, task.id, review.runId, preview);
          needsRender = true;
        }
      }
      if (needsRender && !this.closing) await this.refresh();
    } catch (error) {
      this.log.write('warn', 'review.disk_reconcile.failed', { diagnostic: acpErrorDiagnostic(error) });
    } finally {
      this.reconcilingDisk = false;
      if (this.reconcileDiskQueued && !this.closing) {
        this.reconcileDiskQueued = false;
        this.reviewWatcher.poke();
      }
    }
  }

  private canCommentOnTask(folder: string, taskId: string, runId?: string): boolean {
    if (this.store?.folder !== folder) return false;
    const task = this.tasks.find((row) => row.id === taskId);
    if (task?.status !== 'open' || !onBranch(task, this.branch)) return false;
    const run = this.persistedRuns.get(taskId);
    if (!run) return false;
    const cand = runId ? run.candidates.find((c) => c.runId === runId) : run.candidates[0];
    return !!cand && (cand.phase === 'review' || cand.phase === 'running');
  }

  private async refreshOpenDiffs(folder: string, taskId: string, runId?: string, precomputed?: EditPreview) {
    if (this.store?.folder !== folder) return;
    const task = this.tasks.find((row) => row.id === taskId) ?? {
      id: taskId,
      title: '',
      createdAt: '',
      agent: { kind: 'acp' as const },
      status: 'open' as const,
      branch: this.branch,
    };
    const preview = precomputed ?? (await this.preview(task, runId).catch(() => undefined));
    if (!preview) return;
    const proposedByPath = new Map<string, string>();
    for (const file of preview.files) {
      if (file.proposed !== undefined) proposedByPath.set(file.path, file.proposed);
    }
    const fallbackByPath = new Map<string, string>();
    for (const file of preview.files) {
      if (!proposedByPath.has(file.path) && file.original !== undefined) fallbackByPath.set(file.path, file.original);
    }
    // Also read disk for any open snapshot whose edits were removed altogether in the revised submission.
    await this.documents.refreshTask(
      folder,
      taskId,
      (relativePath, side) => {
        if (side === 'base') return '';
        return proposedByPath.get(relativePath) ?? fallbackByPath.get(relativePath);
      },
      runId,
    );
    // If an open snapshot belonged to a file that now has zero records in the edit list, sync it to the current file on disk.
    const untouchedPaths = new Set<string>();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        const uris = input instanceof vscode.TabInputTextDiff ? [input.modified] : input instanceof vscode.TabInputText ? [input.uri] : [];
        for (const uri of uris) {
          const snap = uri.scheme === 'warden-review' ? this.documents.peek(uri) : undefined;
          if (
            snap?.folder === folder &&
            snap.taskId === taskId &&
            (runId === undefined || (snap.runId ?? 'run-1') === runId) &&
            snap.side === 'proposed' &&
            !proposedByPath.has(snap.path)
          ) {
            untouchedPaths.add(snap.path);
          }
        }
      }
    }
    if (untouchedPaths.size > 0) {
      const diskContents = new Map<string, string>();
      await Promise.all(
        [...untouchedPaths].map(async (rel) => {
          const text = isPlanPath(rel)
            ? ((await readPlanFileContent(this.planFileForTask(task)).catch(() => undefined)) ?? '')
            : await readFile(path.join(folder, rel), 'utf8').catch(() => '');
          diskContents.set(rel, text);
        }),
      );
      await this.documents.refreshTask(folder, taskId, (relativePath, side) => (side === 'proposed' ? diskContents.get(relativePath) : undefined), runId);
    }
  }

  /** Left is the user's file as it is now; right is a read-only snapshot of what accepting would write. */
  private async openDiff(target?: TaskTarget, explicitPath?: string, runId?: string) {
    const folder = this.requireStore().folder;
    const id = targetTaskId(target);
    const filePath = explicitPath ?? (target && typeof target === 'object' && 'path' in target ? target.path : undefined);
    const task = id ? this.tasks.find((row) => row.id === id) : undefined;
    if (!task || !filePath) return;
    const effectiveRunId = runId ?? this.conversations.review(folder, task.id)?.runId ?? 'run-1';
    const candLabel = this.conversations.candidates(folder, task.id)?.find((cand) => cand.runId === effectiveRunId)?.label;
    const file = (await this.preview(task, effectiveRunId)).files.find((row) => row.path === filePath);
    if (!file) throw new Error('This file is no longer part of the submitted edits.');
    if (file.proposed === undefined)
      throw new Error(
        'These edits no longer match your files. Click Accept to ask the agent to repair them against the current content, or Reject to discard this result.',
      );
    const isPlan = isPlanPath(file.path);
    const name = isPlan ? 'plan.md' : path.posix.basename(file.path);
    const displayPath = isPlan ? formatPlanLabel(task.branch) : file.path;
    const left =
      file.original === undefined
        ? await this.documents.add(name, '', file.path, { folder, taskId: task.id, runId: effectiveRunId, side: 'base' })
        : vscode.Uri.file(file.absolute);
    const right = await this.documents.add(name, file.proposed, file.path, { folder, taskId: task.id, runId: effectiveRunId, side: 'proposed' });
    const diffTitle = candLabel ? `${displayPath} (${task.title} · ${candLabel})` : `${displayPath} (${task.title})`;
    await vscode.commands.executeCommand('vscode.diff', left, right, diffTitle, { preview: true });
  }

  private async decide(target: TaskTarget, accept: boolean, runId?: string) {
    const folder = this.requireStore().folder;
    const waiting = this.tasks.filter((task) => this.conversations.review(folder, task.id, runId));
    const task = await this.pickTask(target, accept ? 'Accept the edits of which task?' : 'Reject the edits of which task?', waiting);
    if (!task) throw new Error('No submitted edits are waiting for a decision.');

    let chosenRunId = runId;
    if (!chosenRunId) {
      const taskReviews = this.conversations.reviews(folder).filter((row) => row.binding.taskId === task.id);
      if (taskReviews.length > 1) {
        const picked = await vscode.window.showQuickPick(
          taskReviews.map((row) => ({
            label: row.label,
            description: row.submission.summary || undefined,
            runId: row.runId,
          })),
          { placeHolder: accept ? `Accept which candidate for “${task.title}”?` : `Reject which candidate for “${task.title}”?` },
        );
        if (!picked) return;
        chosenRunId = picked.runId;
      }
    }

    const review = this.conversations.review(folder, task.id, chosenRunId);
    if (!review) throw new Error('No submitted edits are waiting for a decision.');
    // Read the branch now: a checkout may be newer than the last refresh.
    this.observe(await checkedOut(folder));
    const blocked = this.elsewhere(task);
    if (blocked) throw new Error(blocked);
    if (!accept) {
      await this.closeReviewDiffTabs(folder, task.id, review.runId);
      const { deleteTask } = await this.conversations.rejectCandidate(folder, task.id, review.runId);
      this.log.write('info', 'review.rejected', { task: task.id, run: review.runId, submission: review.submission.id, deleteTask });
      if (deleteTask) {
        await this.closeReviewDiffTabs(folder, task.id);
        this.planTaskIds.delete(task.id);
        this.stepTaskKeys.delete(task.id);
        this.clearTaskErrors(task.id);
        await this.conversations.forgetTask(folder, task.id);
      }
      return;
    }

    const preview = await this.preview(task, review.runId);
    // Applying writes the saved file; an unsaved editor would then conflict with what was just reviewed.
    const targets = new Set(preview.files.map((file) => normalizeFsPath(file.absolute)));
    const dirty = vscode.workspace.textDocuments.filter((doc) => doc.isDirty && doc.uri.scheme === 'file' && targets.has(normalizeFsPath(doc.uri.fsPath)));
    if (dirty.length) throw new Error(`Save or revert ${dirty.map((doc) => path.basename(doc.uri.fsPath)).join(', ')} before accepting.`);

    const outcome = await this.conversations.acceptCandidate(folder, task.id, review.runId);
    this.log.write('info', 'review.accepted', {
      task: task.id,
      run: review.runId,
      submission: review.submission.id,
      stale: outcome.applied ? 0 : outcome.failures.length,
    });
    if (outcome.applied) {
      await this.closeReviewDiffTabs(folder, task.id);
      return;
    }
    void vscode.window.showWarningMessage(
      `Warden: nothing was applied. ${outcome.failures.map((row) => `Edit #${row.id} cannot be applied`).join('; ')}. The agent was told and can redo them.`,
    );
  }

  private agentProcesses(): AgentProcess[] {
    const workbench = this.agentSetup.readiness.process();
    const tasks = this.conversations.processes();
    return [
      ...(workbench ? [{ ...workbench, kind: 'workbench' as const, status: this.agentSetup.readiness.snapshot().status }] : []),
      ...tasks.map((process) => ({ ...process, kind: 'task' as const })),
    ];
  }

  private async endAgentProcess(process: AgentProcess) {
    if (process.kind === 'workbench') {
      if (this.agentSetup.readiness.process()?.pid === process.pid) await this.agentSetup.disconnect();
      return;
    }
    const { binding, pid } = process;
    const live = () => this.conversations.processes().find((row) => row.binding.identity === binding.identity && row.pid === pid);
    // A replaced or finished row must not end a newer process for the same task.
    if (!live()) return;
    if (['running', 'cancelling'].includes(live()!.status)) {
      const end = 'End Agent Process';
      const detail = 'The task stops and any unsubmitted edits are discarded. Your files are not changed.';
      if (!(await this.confirm(`End the agent for “${binding.title}”?`, detail, end)) || !live()) return;
    }
    await this.conversations.endProcess(binding.folder, binding.taskId, pid);
  }

  async close() {
    this.log.write('info', 'extension.close.start');
    this.closing = true;
    this.dataWatcher?.close();
    this.reviewWatcher.close();
    this.head?.watcher.close();
    const closed = await Promise.allSettled([this.agentSetup.close(), this.conversations.close()]);
    for (const result of closed)
      if (result.status === 'rejected') this.log.write('error', 'extension.agent.cleanup.failed', { diagnostic: acpErrorDiagnostic(result.reason) });
    await this.reading;
    this.log.write('info', 'extension.close.end');
  }
}
