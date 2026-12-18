import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { TaskStore, WardenError, checkedOut } from '@warden/engine';
import { DiagnosticLog, findTodos } from '@warden/shared';
import type { AcpBinding, Task } from '@warden/shared';
import { AcpConversations } from './acp/conversations.js';
import { acpDiagnosticSecrets, acpErrorDiagnostic } from './acp/diagnostics.js';
import { readWorkspaceReference } from './acp/file-reference.js';
import { AcpAgentSetup } from './acp/setup.js';
import { Documents } from './documents.js';
import { previewEdits, readEditList } from './edits/preview.js';
import type { AgentChannel, AgentProcess, WorkbenchError, WorkbenchState } from './model.js';
import { PerformanceLog } from './performance.js';
import type { PerformanceSpan } from './performance.js';
import { agentMenu, agentProblem, agentRemedy, processRow } from './agent-menu.js';
import type { AgentMenuAction } from './agent-menu.js';
import { Sidebar, onBranch } from './sidebar.js';
import type { SidebarNode } from './sidebar.js';
import { TodoLens } from './todo-lens.js';

type Node = SidebarNode;

/** Commands that stay usable while no agent is available, so the user can fix that. */
const agentCommands = new Set(['configureAgents', 'chooseAgentPreset', 'checkAgent', 'cancelAgentCheck', 'showOutput']);

/**
 * The passive workbench: an ordered task list for the open folder, one agent conversation per
 * task, and the user's decision on each submitted edit list. It never edits files itself; an
 * accepted submission is applied by the task's edit session.
 */
export class Workbench {
  private readonly output = vscode.window.createOutputChannel('Warden', { log: true });
  private readonly log = new DiagnosticLog((level, line) => this.output[level](line), { run: randomUUID() }, acpDiagnosticSecrets());
  private readonly performance: PerformanceLog;
  private activation?: PerformanceSpan;
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 20);
  private readonly documents: Documents;
  private readonly conversations: AcpConversations;
  private readonly agentSetup: AcpAgentSetup;
  private readonly sidebar: Sidebar;
  private readonly todos = new TodoLens(() => this.ready && !!this.store);
  private readonly extensionUri: vscode.Uri;
  private readonly errors = new Map<string, WorkbenchError>();
  private readonly contexts = new Map<string, unknown>();
  private store?: TaskStore;
  private tasks: Task[] = [];
  private branch: string | null = null;
  private head?: { directory: string; watcher: FSWatcher };
  private loading = true;
  private closing = false;
  private reading?: Promise<void>;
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
      () => {
        this.conversations?.refresh();
        this.render();
      },
      context.globalState,
      this.performance,
      this.log.child({ component: 'acp.workbench' }),
    );
    this.extensionUri = context.extensionUri;
    this.documents = new Documents(context);
    void this.documents.prune().catch((error) => this.log.write('warn', 'review.snapshots.prune.failed', { diagnostic: acpErrorDiagnostic(error) }));
    this.conversations = new AcpConversations(
      context,
      (binding, reference) => this.openReference(binding, reference),
      () => this.render(),
      (error) => this.log.write('error', 'conversation.failed', { diagnostic: acpErrorDiagnostic(error) }),
      async () => {
        await vscode.commands.executeCommand('warden.configureAgents');
      },
      (profile, message) => this.agentSetup.readiness.unavailable(profile, message),
      () => {
        const readiness = this.agentSetup.readiness.snapshot();
        return readiness.status === 'ready' ? readiness.profile?.id : undefined;
      },
      this.log.child({ component: 'acp.task' }),
      // The zero-argument client reads the user's own Anthropic credentials from the environment.
      () => new Anthropic(),
      () => void this.refresh(),
      (_repository, taskId) => this.elsewhere(this.tasks.find((task) => task.id === taskId)),
    );
    this.sidebar = new Sidebar(
      () => this.state(),
      (task) => this.editFiles(task),
      (taskId, before) => this.run('tasks', () => this.requireStore().move(taskId, before)),
    );
    this.status.command = 'warden.task.focus';
    context.subscriptions.push(
      this.agentSetup,
      this.sidebar,
      this.todos,
      // Only the user's own saved files: a review snapshot is not theirs to implement against.
      vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this.todos),
      this.output,
      this.status,
      vscode.workspace.registerTextDocumentContentProvider('warden-review', this.documents),
      vscode.workspace.onDidCloseTextDocument((doc) => this.documents.remove(doc.uri)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('warden.agent') && !event.affectsConfiguration('warden.anthropicModel')) return;
        this.log.write('info', 'agent.channel.changed', { channel: this.channel });
        if (this.channel === 'acp') this.agentSetup.start();
        this.render();
      }),
      // Another window on the same folder may have changed the task list.
      vscode.window.onDidChangeWindowState((window) => {
        if (window.focused) void this.refresh();
      }),
    );
    const commands: Record<string, (node?: Node) => unknown> = {
      refresh: () => this.refresh(),
      createTask: () => this.createTask(),
      selectTask: (node) => this.openChat(node),
      chat: (node) => this.openChat(node),
      switchChat: () => this.openChat(),
      expandChat: () => this.conversations.expand(),
      renameTask: (node) => this.renameTask(node),
      deleteTask: (node) => this.deleteTask(node),
      moveTaskUp: (node) => this.moveTaskBy(node, -1),
      moveTaskDown: (node) => this.moveTaskBy(node, 1),
      moveTaskToBranch: (node) => this.moveTaskToBranch(node),
      openDiff: (node) => this.openDiff(node),
      acceptEdits: (node) => this.decide(node, true),
      rejectEdits: (node) => this.decide(node, false),
      copyLocation: () => this.documents.copyLocation(),
      sendSelectionToAgent: () => this.sendSelectionToAgent(),
      showOutput: () => this.output.show(true),
      configureAgents: () => this.configureAgents(),
      chooseAgentPreset: () => this.agentSetup.configure(),
      checkAgent: () => (this.conversations.configuration().status === 'configured' ? this.agentSetup.check() : this.configureAgents()),
      cancelAgentCheck: () => this.agentSetup.disconnect(),
    };
    context.subscriptions.push(
      vscode.commands.registerCommand('warden.implementTodo', (uri?: vscode.Uri, line?: number) => this.run('tasks', () => this.implementTodo(uri, line))),
    );
    for (const [name, action] of Object.entries(commands))
      context.subscriptions.push(
        vscode.commands.registerCommand(`warden.${name}`, (node?: Node) =>
          this.run(agentCommands.has(name) ? 'agent' : node?.kind === 'task' || node?.kind === 'file' ? `task:${node.task.id}` : 'tasks', async () => {
            if (!agentCommands.has(name) && !this.ready) {
              await this.configureAgents();
              return;
            }
            return action(node);
          }),
        ),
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

  private state(): WorkbenchState {
    const folder = this.store?.folder;
    // A submission of another branch's task keeps waiting, but is offered for a decision only on its branch.
    const here = new Set(this.tasks.filter((task) => onBranch(task, this.branch)).map((task) => task.id));
    const reviewing = folder
      ? this.conversations.reviews().flatMap((row) => (row.binding.repository === folder && here.has(row.binding.taskId) ? [row.binding.taskId] : []))
      : [];
    const activity: Record<string, string> = {};
    for (const task of this.tasks) {
      const label = folder && this.conversations.activity(folder, task.id);
      if (label) activity[task.id] = label;
    }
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
      reviewing,
      activity,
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
    const acp = state.channel === 'acp';
    this.publish('warden.agentConfiguration', state.agentConfiguration.status);
    this.publish('warden.agentReadiness', state.agentReadiness.status);
    this.publish('warden.agentReady', state.ready);
    this.publish('warden.loading', state.loading);
    // A connection in progress needs nothing from the user; setup is offered only once it does.
    this.publish(
      'warden.agentSetupRequired',
      acp && !state.loading && !state.ready && (state.agentConfiguration.status !== 'configured' || !this.agentSetup.connecting),
    );
    if (state.ready && state.folder)
      this.conversations.prewarm(
        state.folder,
        state.tasks.filter((task) => task.status === 'open' && onBranch(task, state.branch)).map((task) => task.id),
      );
    if (state.reviewing.length) {
      this.status.text = `$(git-pull-request) Warden: ${state.reviewing.length} to review`;
      this.status.tooltip = 'An agent submitted edits and is waiting for your decision.';
      this.status.show();
    } else this.status.hide();
    this.sidebar.refresh();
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

  /** One failure boundary for every command: the reason is logged, shown, and kept on its row. */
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
    this.reading ??= (async () => {
      try {
        if (this.store) {
          this.observe(await checkedOut(this.store.folder));
          this.tasks = (await this.store.load()).tasks;
        }
        this.errors.delete('load');
      } catch (error) {
        this.tasks = [];
        this.errors.set('load', {
          scope: 'load',
          message: error instanceof Error ? error.message : String(error),
          code: error instanceof WardenError ? error.code : undefined,
        });
        this.log.write('error', 'tasks.load.failed', { diagnostic: acpErrorDiagnostic(error) });
      } finally {
        this.reading = undefined;
        this.render();
      }
    })();
    return this.reading;
  }

  /** Follows checkouts. Git replaces HEAD by renaming, so the directory is watched, not the file. */
  private observe({ branch, gitDirectory }: Awaited<ReturnType<typeof checkedOut>>) {
    if (branch !== this.branch) this.log.write('info', 'branch.changed', { from: this.branch, to: branch });
    this.branch = branch;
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
    if (folder) this.store = new TaskStore(folder, undefined, this.log);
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

  /** Without a configured agent the only useful step is choosing one; otherwise offer what the state allows. */
  private async configureAgents() {
    const state = this.state();
    if (state.channel === 'acp' && state.agentConfiguration.status === 'missing') return this.agentSetup.configure();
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
      case 'preset':
        return this.agentSetup.configure();
      case 'profiles':
        return setting('warden.acpAgents');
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

  /** Lists only this window's live processes; other windows own and end their own agents. */
  private async pickAgentProcess() {
    const picked = await vscode.window.showQuickPick(
      this.agentProcesses().map((process) => ({ ...processRow(process), process })),
      { title: 'End Agent Process', placeHolder: 'Agent processes started by Warden in this window' },
    );
    if (picked) await this.endAgentProcess(picked.process);
  }

  private async pickTask(node: Node | undefined, placeholder: string, candidates = this.tasks) {
    if (node?.kind === 'task' || node?.kind === 'file') return this.tasks.find((task) => task.id === node.task.id);
    if (candidates.length < 2) return candidates[0];
    const picked = await vscode.window.showQuickPick(
      candidates.map((task) => ({ label: task.title, description: task.status === 'applied' ? 'Applied' : undefined, task })),
      { placeHolder: placeholder },
    );
    return picked?.task;
  }

  private async createTask() {
    const store = this.requireStore();
    const title = await this.ask({ title: 'New Task', prompt: 'What should change?', ignoreFocusOut: true });
    if (!title?.trim()) return;
    const task = await store.create({
      title,
      agent: this.channel === 'anthropic' ? { kind: 'anthropic', model: this.model } : { kind: 'acp' },
      branch: (await checkedOut(store.folder)).branch,
    });
    await this.refresh();
    await this.conversations.show(store.folder, task.id);
  }

  /** A TODO becomes a task whose draft points at the comment; the user adds detail and sends it. */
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
    const title = (todo.text || `${todo.marker} in ${relative}`).slice(0, 120);
    const task = await store.create({
      title,
      agent: this.channel === 'anthropic' ? { kind: 'anthropic', model: this.model } : { kind: 'acp' },
      branch: (await checkedOut(store.folder)).branch,
    });
    this.log.write('info', 'todo.task.created', { task: task.id, path: relative, line: todo.line + 1, unsaved: document.isDirty });
    await this.refresh();
    await this.conversations.append(
      store.folder,
      task.id,
      `Propose edits that implement the ${todo.marker} comment at ${relative}:${todo.line + 1} and remove the comment:\n\n${document.lineAt(todo.line).text.trim()}${document.isDirty ? '\n\n(The file has unsaved changes; read the saved file.)' : ''}`,
    );
  }

  private async openChat(node?: Node) {
    const task = await this.pickTask(node, 'Open the chat of which task?');
    if (task) await this.conversations.show(this.requireStore().folder, task.id);
  }

  private async renameTask(node?: Node) {
    const store = this.requireStore();
    const task = await this.pickTask(node, 'Rename which task?');
    if (!task) return;
    const title = await this.ask({ title: 'Rename Task', value: task.title, ignoreFocusOut: true });
    if (!title?.trim() || title.trim() === task.title) return;
    const renamed = await store.rename(task.id, title);
    this.conversations.retitle(store.folder, task.id, renamed.title);
  }

  private async deleteTask(node?: Node) {
    const store = this.requireStore();
    const task = await this.pickTask(node, 'Delete which task?');
    if (!task) return;
    const remove = 'Delete Task';
    const detail = 'Its conversation and any edits the agent has proposed are discarded. Your files are not changed.';
    if (!(await this.confirm(`Delete “${task.title}”?`, detail, remove))) return;
    // The agent must be stopped first, or a late submit could still reach the user's files.
    const release = await this.conversations.prepareDeletion(store.folder, task.id);
    try {
      await this.conversations.deleteRecords(store.folder, task.id);
      await store.remove(task.id);
      await this.conversations.forgetTask(store.folder, task.id);
      await rm(this.editsFile(task.id), { force: true });
    } finally {
      release();
    }
  }

  private async moveTaskBy(node: Node | undefined, offset: -1 | 1) {
    const selected = node?.kind === 'task' ? node : this.sidebar.view.selection.find((row) => row.kind === 'task');
    if (selected?.kind !== 'task') return;
    const moving = this.tasks.find((task) => task.id === selected.task.id);
    if (!moving) return;
    // A task moves among the rows shown beside it: its own branch group, or the checked-out list.
    const here = onBranch(moving, this.branch);
    const rows = this.tasks.filter((task) => (here ? onBranch(task, this.branch) : task.branch === moving.branch));
    const index = rows.indexOf(moving);
    const target = index + offset;
    if (target < 0 || target >= rows.length) return;
    // Moving down places the task before the row after its new neighbour.
    await this.requireStore().move(moving.id, (offset < 0 ? rows[target] : rows[target + 1])?.id ?? null);
  }

  /** A branch can be renamed, merged or deleted; its unfinished tasks then continue where the user is. */
  private async moveTaskToBranch(node?: Node) {
    const store = this.requireStore();
    const { branch } = await checkedOut(store.folder);
    const task = await this.pickTask(
      node,
      'Move which task to the current branch?',
      this.tasks.filter((row) => !onBranch(row, branch)),
    );
    if (!task || onBranch(task, branch)) return;
    // The edit list was written against the other branch's files; accepting matches it again here.
    await store.setBranch(task.id, branch);
    this.log.write('info', 'task.branch.moved', { task: task.id, from: task.branch, to: branch });
  }

  private editsFile(taskId: string) {
    return path.join(this.requireStore().directory, 'edits', `${taskId}.json`);
  }

  private async preview(task: Task) {
    const list = await readEditList(this.editsFile(task.id));
    return list ? previewEdits(this.requireStore().folder, list) : { files: [], failures: [] };
  }

  private async editFiles(task: Task): Promise<SidebarNode[]> {
    try {
      const preview = await this.preview(task);
      return [
        ...preview.failures.map((row): SidebarNode => ({ kind: 'notice', task, message: `Edit #${row.id} cannot be applied: ${row.reason}` })),
        ...preview.files.map((file): SidebarNode => ({ kind: 'file', task, path: file.path, create: file.original === undefined })),
      ];
    } catch (error) {
      this.log.write('error', 'edits.preview.failed', { task: task.id, diagnostic: acpErrorDiagnostic(error) });
      return [{ kind: 'notice', task, message: error instanceof Error ? error.message : String(error) }];
    }
  }

  /** Left is the user's file as it is now; right is a read-only snapshot of what accepting would write. */
  private async openDiff(node?: Node) {
    if (node?.kind !== 'file') return;
    const folder = this.requireStore().folder;
    const file = (await this.preview(node.task)).files.find((row) => row.path === node.path);
    if (!file) throw new Error('This file is no longer part of the submitted edits.');
    if (file.proposed === undefined)
      throw new Error('These edits no longer match your files. Reject them so the agent can redo them against the current content.');
    const name = path.posix.basename(file.path);
    const left = file.original === undefined ? await this.documents.add(name, '', folder, file.path) : vscode.Uri.file(file.absolute);
    const right = await this.documents.add(name, file.proposed, folder, file.path);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${file.path} (${node.task.title})`, { preview: true });
  }

  private async decide(node: Node | undefined, accept: boolean) {
    const folder = this.requireStore().folder;
    const waiting = this.tasks.filter((task) => this.conversations.review(folder, task.id));
    const task = await this.pickTask(node, accept ? 'Accept the edits of which task?' : 'Reject the edits of which task?', waiting);
    const review = task && this.conversations.review(folder, task.id);
    if (!task || !review) throw new Error('No submitted edits are waiting for a decision.');
    // Read the branch now: a checkout may be newer than the last refresh.
    this.observe(await checkedOut(folder));
    const blocked = this.elsewhere(task);
    if (blocked) throw new Error(blocked);
    if (!accept) {
      const comment = await this.ask({
        title: `Reject Edits: ${task.title}`,
        prompt: 'Tell the agent what to change',
        ignoreFocusOut: true,
      });
      if (comment === undefined) return;
      this.log.write('info', 'review.rejected', { task: task.id, submission: review.submission.id, commented: !!comment.trim() });
      review.decide({ decision: 'reject', comment: comment.trim() });
      return;
    }
    const preview = await this.preview(task);
    // Applying writes the saved file; an unsaved editor would then conflict with what was just reviewed.
    const targets = new Set(preview.files.map((file) => file.absolute));
    const dirty = vscode.workspace.textDocuments.filter((doc) => doc.isDirty && doc.uri.scheme === 'file' && targets.has(doc.uri.fsPath));
    if (dirty.length) throw new Error(`Save or revert ${dirty.map((doc) => path.basename(doc.uri.fsPath)).join(', ')} before accepting.`);
    this.log.write('info', 'review.accepted', { task: task.id, submission: review.submission.id, stale: preview.failures.length });
    review.decide({ decision: 'accept' });
    if (preview.failures.length)
      void vscode.window.showWarningMessage(
        `Warden: nothing was applied. ${preview.failures.map((row) => `Edit #${row.id} cannot be applied`).join('; ')}. The agent was told and can redo them.`,
      );
  }

  /** File links in Task Chat open the user's own file; they never invoke URI handlers. */
  private async openReference(binding: AcpBinding, reference: string) {
    const file = await readWorkspaceReference(binding.repository, reference);
    const line = (file.line ?? 1) - 1;
    const column = (file.column ?? 1) - 1;
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(binding.repository, file.path)), {
      preview: true,
      selection: new vscode.Range(line, column, line, column),
    });
  }

  private async sendSelectionToAgent() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) throw new Error('Select the text to reference first.');
    const text = editor.document.getText(editor.selection);
    if (text.length > 80_000) throw new Error('The selection is too long. Select less text and retry.');
    const uri = editor.document.uri;
    const source = uri.scheme === 'warden-review' ? await this.documents.snapshot(uri) : undefined;
    const origin = source
      ? `Proposed content (read-only, not in the file yet): ${source.path}`
      : `File: ${uri.toString()}${editor.document.isDirty ? ' (includes unsaved content; for reference only)' : ''}`;
    const start = editor.selection.start.line + 1;
    const end = editor.selection.end.line + (editor.selection.end.character === 0 && editor.selection.end.line > editor.selection.start.line ? 0 : 1);
    const task = await this.pickTask(
      undefined,
      'Add the selection to which task?',
      this.tasks.filter((row) => row.status === 'open' && onBranch(row, this.branch)),
    );
    if (!task) return;
    await this.conversations.append(
      this.requireStore().folder,
      task.id,
      `${origin}\nLines: ${start}–${end}\nThe following content is provided only as context:\n\n${text}`,
    );
  }

  private agentProcesses(): AgentProcess[] {
    const workbench = this.agentSetup.readiness.process();
    const tasks = this.conversations.processes().sort((a, b) => a.startedAt.localeCompare(b.startedAt));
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
    if (['running', 'waiting_permission', 'cancelling'].includes(live()!.status)) {
      const end = 'End Agent Process';
      const detail = 'The current turn stops and a pending submission is withdrawn. The conversation and proposed edits are kept.';
      if (!(await this.confirm(`End the agent for “${binding.title}”?`, detail, end)) || !live()) return;
    }
    await this.conversations.endProcess(binding.repository, binding.taskId, pid);
  }

  async close() {
    this.log.write('info', 'extension.close.start');
    this.closing = true;
    this.head?.watcher.close();
    const closed = await Promise.allSettled([this.agentSetup.close(), this.conversations.close()]);
    for (const result of closed)
      if (result.status === 'rejected') this.log.write('error', 'extension.agent.cleanup.failed', { diagnostic: acpErrorDiagnostic(result.reason) });
    await this.reading;
    this.log.write('info', 'extension.close.end');
  }
}
