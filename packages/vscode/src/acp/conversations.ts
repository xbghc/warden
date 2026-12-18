import * as vscode from 'vscode';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { rm } from 'node:fs/promises';
import { TaskStore } from '@warden/engine';
import { DiagnosticLog, diagnosticError, parseAcpAction } from '@warden/shared';
import type { AcpAction, AcpBinding, AcpConfiguration, AcpModel, AcpStatus, AcpViewState } from '@warden/shared';
import type { AcpProfile, AgentProcessInfo } from './contracts.js';
import { resolveAcpBinding, validateAcpBinding } from './binding.js';
import { autoApproveRepositoryReads, readAcpProfiles } from './setup.js';
import { AcpSession } from './session.js';
import { AcpSessionStorage } from './storage.js';
import { AcpModelPreferences } from './model-preferences.js';
import { AcpDraft } from './draft.js';
import { acpErrorMessage } from './diagnostics.js';
import { API_PROFILE_ID, ApiSession } from '../edits/api-session.js';
import { EDIT_INSTRUCTIONS } from '../edits/instructions.js';
import { EditToolServer } from '../edits/mcp.js';
import { EditSession, fileEditStore, type EditSubmission, type EditVerdict } from '../edits/session.js';

interface ChatSurface {
  webview: vscode.Webview;
  location: 'sidebar' | 'editor';
  ready: boolean;
  capture?: { id: string; finish(error?: Error): void };
}

interface Conversation {
  binding: AcpBinding;
  store: TaskStore;
  /** Either transport; Task Chat drives both through the same operations. */
  session: TaskSession;
  /** Set for a Messages API conversation, which has no ACP profile or agent process. */
  api?: { model: string };
  edits: EditSession;
  editsFile: string;
  tools?: EditToolServer;
  review?: PendingReview;
  panelId: string;
  panel?: vscode.WebviewPanel;
  surface?: ChatSurface;
  viewState?: AcpViewState;
  draft: AcpDraft;
  draftKey: string;
  draftSave: Promise<void>;
  connecting?: Promise<void>;
  sending: boolean;
  submittedDraft?: AcpModel['submittedDraft'];
  error?: string;
  renderTimer?: ReturnType<typeof setTimeout>;
}

type TaskSession = Pick<
  AcpSession,
  | 'initialize'
  | 'snapshot'
  | 'currentStatus'
  | 'hasOpenTurn'
  | 'isBusy'
  | 'retitle'
  | 'send'
  | 'cancel'
  | 'disconnect'
  | 'newConversation'
  | 'close'
  | 'respondPermission'
  | 'authenticate'
  | 'setConfigOption'
  | 'setMode'
> & { process(): AgentProcessInfo | undefined; connect(profile?: AcpProfile, options?: { resume: boolean }): Promise<void> };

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

/** Conversation routing never depends on the workbench's currently selected repository. */
export class AcpConversations {
  private readonly entries = new Map<string, Conversation>();
  private readonly opening = new Map<string, Promise<Conversation>>();
  private readonly prewarmedBindings = new Map<string, Promise<AcpBinding>>();
  private readonly stores = new Map<string, TaskStore>();
  private readonly deleting = new Set<string>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private closed = false;
  private sidebar?: vscode.WebviewView;
  private sidebarWaiter?: { resolve(view: vscode.WebviewView): void; reject(error: Error): void };
  private sidebarEntry?: Conversation;
  private transition: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly openFile: (binding: AcpBinding, reference: string) => Promise<void>,
    private readonly changed: () => void,
    private readonly report: (error: unknown) => void,
    private readonly configureAgents: () => Promise<void>,
    private readonly connectionFailed: (profile: AcpProfile, message: string) => void,
    private readonly defaultProfileId: () => string | undefined,
    private readonly log = new DiagnosticLog(),
    private readonly client: () => Anthropic = () => {
      throw new Error('The Anthropic API client is unavailable.');
    },
    /** The saved task list changed outside a workbench command. */
    private readonly taskChanged: () => void = () => {},
    /** Why a task cannot take a message now, if it cannot. */
    private readonly blocked: (repository: string, taskId: string) => string | undefined = () => undefined,
  ) {
    this.subscriptions.push(
      vscode.window.registerWebviewViewProvider(
        'warden.taskChat',
        {
          resolveWebviewView: (view) => this.resolveSidebar(view),
        },
        { webviewOptions: { retainContextWhenHidden: true } },
      ),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('warden.acpAgents')) return;
        for (const entry of this.entries.values()) this.render(entry);
        this.changed();
      }),
    );
  }

  private key(repository: string, taskId: string) {
    return JSON.stringify([repository, taskId]);
  }
  private profiles(): AcpProfile[] {
    return readAcpProfiles();
  }
  private profile(id: string) {
    const profile = this.profiles().find((row) => row.id === id);
    if (!profile) throw new Error('This agent profile no longer exists. Configure warden.acpAgents in User settings.');
    return profile;
  }
  private conversationProfile(entry: Conversation, requestedId: string) {
    const id = entry.session.snapshot().record.profileId ?? this.defaultProfileId();
    if (!id || id !== requestedId) throw new Error('The agent changed. Reconnect with Warden: Configure ACP and try again.');
    return this.profile(id);
  }
  refresh() {
    for (const entry of this.entries.values()) this.render(entry);
  }
  configuration(): AcpConfiguration {
    try {
      const count = this.profiles().length;
      return count ? { status: 'configured', count } : { status: 'missing' };
    } catch (error) {
      return { status: 'invalid', message: error instanceof Error ? error.message : String(error) };
    }
  }
  private store(repository: string) {
    let store = this.stores.get(repository);
    if (!store) {
      store = new TaskStore(repository, undefined, this.log);
      this.stores.set(repository, store);
    }
    return store;
  }
  /** Resolve task bindings before the user opens Task Chat. */
  prewarm(repository: string, taskIds: string[] = []) {
    if (this.closed || !vscode.workspace.isTrusted || !repository) return;
    for (const taskId of taskIds) {
      const key = this.key(repository, taskId);
      if (this.entries.has(key) || this.opening.has(key) || this.prewarmedBindings.has(key) || this.deleting.has(key)) continue;
      const warming = resolveAcpBinding(this.store(repository), taskId);
      this.prewarmedBindings.set(key, warming);
      void warming.catch(() => {
        if (this.prewarmedBindings.get(key) === warming) this.prewarmedBindings.delete(key);
      });
    }
  }
  private async create(repository: string, taskId: string) {
    const key = this.key(repository, taskId);
    const prewarmed = this.prewarmedBindings.get(key);
    this.prewarmedBindings.delete(key);
    const store = this.store(repository);
    const task = await store.task(taskId);
    const binding = (await prewarmed?.catch(() => undefined)) ?? (await resolveAcpBinding(store, taskId));
    const draftKey = `warden.acpDraft:${createHash('sha256')
      .update(JSON.stringify([repository, taskId, binding.identity]))
      .digest('hex')}`;
    const entry = {
      binding,
      store,
      editsFile: path.join(store.directory, 'edits', `${taskId}.json`),
      panelId: randomUUID(),
      draft: new AcpDraft(this.context.workspaceState.get<string>(draftKey, '')),
      draftKey,
      viewState: this.context.workspaceState.get<AcpViewState>(`${draftKey}:view`),
      draftSave: Promise.resolve(),
      sending: false,
    } as Conversation;
    entry.edits = new EditSession({
      root: repository,
      store: fileEditStore(entry.editsFile),
      // The agent's submit call stays open until the user answers in the workbench.
      review: (submission, signal) =>
        new Promise<EditVerdict>((resolve, reject) => {
          const settle = () => {
            if (entry.review?.submission !== submission) return false;
            entry.review = undefined;
            this.changed();
            return true;
          };
          entry.review = { binding: entry.binding, submission, decide: (verdict) => settle() && resolve(verdict) };
          signal.addEventListener('abort', () => settle() && reject(new Error('The agent stopped waiting.')), { once: true });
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
    const storage = new AcpSessionStorage(
      path.join(store.directory, 'acp'),
      binding,
      () => validateAcpBinding(store, binding),
      () => validateAcpBinding(store, binding),
    );
    const validate = async () => {
      if (!vscode.workspace.isTrusted || this.closed) throw new Error('Agent actions are unavailable for this workspace.');
      await validateAcpBinding(store, binding);
    };
    const changed = () => {
      this.changed();
      this.scheduleRender(entry);
      // Accepted edits end the task: once its last turn has settled, the session is closed.
      if (entry.edits.snapshot().finished && entry.session.currentStatus() === 'connected') void entry.session.disconnect().catch(this.report);
    };
    if (task.agent.kind === 'anthropic') {
      entry.api = { model: task.agent.model };
      entry.session = new ApiSession({ binding, model: task.agent.model, storage, edits: entry.edits, client: this.client, validate, changed, log: this.log });
    } else {
      const tools = await EditToolServer.start(entry.edits, this.log);
      entry.tools = tools;
      let warned = false;
      // Agents start the relay when the session opens. One that has not by its first turn was given the
      // tools and did not take them, which otherwise shows only as an agent editing files itself.
      const turnStarted = () => {
        entry.edits.turnStarted();
        if (tools.connected || warned) return;
        warned = true;
        this.log.write('warn', 'edits.mcp.unconnected', { task: taskId, profile: entry.session.snapshot().record.profileId });
        void vscode.window
          .showWarningMessage(
            `Warden: the agent for “${binding.title}” has not connected to Warden's edit tools, so it may be unable to propose edits. Check that the agent supports MCP servers passed over ACP.`,
            'Show Output',
          )
          .then((choice) => choice && vscode.commands.executeCommand('warden.showOutput'));
      };
      entry.session = new AcpSession({
        binding,
        modelPreferences: new AcpModelPreferences(this.context.globalState),
        storage,
        validate,
        tools: { instructions: EDIT_INSTRUCTIONS, mcpServers: [tools.descriptor()], turnStarted },
        // The user's folder is the only place the agent works; its files may be read without asking.
        readRoots: async () => (autoApproveRepositoryReads() ? [{ path: repository, identity: binding.identity }] : []),
        changed,
        connectionFailed: this.connectionFailed,
        log: this.log,
        report: (diagnostic) => console.error(diagnostic),
      });
    }
    await entry.session.initialize();
    if (this.closed) {
      await entry.session.close();
      await entry.tools?.close();
      throw new Error('The Warden session is closed.');
    }
    this.entries.set(this.key(repository, taskId), entry);
    this.log.write('debug', 'acp.conversation.opened', { task: taskId });
    return entry;
  }

  private async ensure(repository: string, taskId: string) {
    if (this.closed || !vscode.workspace.isTrusted) throw new Error('Open and trust a workspace first.');
    const key = this.key(repository, taskId);
    if (this.deleting.has(key)) throw new Error('This task is being deleted.');
    let opening = this.opening.get(key);
    if (!opening) {
      opening = (async () => {
        const previous = this.entries.get(key);
        if (previous) {
          let binding: AcpBinding;
          try {
            binding = await resolveAcpBinding(previous.store, taskId);
          } catch (error) {
            // A missing or busy checkout must not hide an existing connection's stop controls.
            previous.error = error instanceof Error ? error.message : String(error);
            return previous;
          }
          if (binding.identity === previous.binding.identity) return previous;
          // Only a live process or attempt can still act for the replaced task. An error status
          // after a crash or failed connect has nothing left to end, so it is replaced too.
          if (previous.connecting || previous.session.process() || ['connecting', 'resetting'].includes(previous.session.currentStatus())) {
            previous.error =
              'This task was replaced. End the original agent process with Warden: Configure ACP › Agent Processes, then reopen the task conversation.';
            return previous;
          }
          // Old transcripts remain under their original allocation identity.
          await this.release(previous);
          await previous.session.close();
          await previous.tools?.close();
          await previous.draftSave;
          clearTimeout(previous.renderTimer);
          this.entries.delete(key);
        }
        return this.create(repository, taskId);
      })();
      this.opening.set(key, opening);
    }
    let entry: Conversation;
    try {
      entry = await opening;
    } finally {
      if (this.opening.get(key) === opening) this.opening.delete(key);
    }
    if (this.closed) throw new Error('The Warden session is closed.');
    return entry;
  }

  /** Live task agent processes in this window, across every repository with an open conversation. */
  processes(): TaskAgentProcess[] {
    return [...this.entries.values()].flatMap((entry) => {
      const process = entry.session.process();
      return process ? [{ ...process, binding: entry.binding, status: entry.session.currentStatus() }] : [];
    });
  }

  async endProcess(repository: string, taskId: string, pid: number) {
    const entry = this.entries.get(this.key(repository, taskId));
    if (!entry || this.closed || entry.session.process()?.pid !== pid) return;
    entry.error = undefined;
    await entry.session.disconnect();
    this.render(entry);
    this.changed();
  }

  /** Submissions waiting for the user, across every open conversation. */
  reviews(): PendingReview[] {
    return [...this.entries.values()].flatMap((entry) => (entry.review ? [entry.review] : []));
  }

  review(repository: string, taskId: string): PendingReview | undefined {
    return this.entries.get(this.key(repository, taskId))?.review;
  }

  /** Titles are not part of a binding's identity, so a rename updates live conversations in place. */
  retitle(repository: string, taskId: string, title: string) {
    const key = this.key(repository, taskId);
    this.prewarmedBindings.delete(key);
    const entry = this.entries.get(key);
    if (!entry || entry.binding.title === title) return;
    entry.binding = { ...entry.binding, title };
    entry.session.retitle(title);
    if (entry.panel) entry.panel.title = `${title} · Agent`;
  }

  hasConnection(repository: string, taskId: string) {
    const entry = this.entries.get(this.key(repository, taskId));
    return !!entry && (!!entry.connecting || entry.session.currentStatus() !== 'disconnected');
  }

  async prepareDeletion(repository: string, taskId: string) {
    const key = this.key(repository, taskId);
    if (this.deleting.has(key)) throw new Error('This task is already being deleted.');
    this.deleting.add(key);
    this.prewarmedBindings.delete(key);
    try {
      await this.opening.get(key);
      const entry = this.entries.get(key);
      if (entry) {
        await this.release(entry);
        await entry.session.disconnect();
        await entry.connecting?.catch(() => undefined);
        await entry.draftSave;
      }
    } catch (error) {
      this.deleting.delete(key);
      throw error;
    }
    return () => this.deleting.delete(key);
  }

  /** Call while the task still exists and after prepareDeletion: its records are found through its binding. */
  async deleteRecords(repository: string, taskId: string) {
    const store = this.store(repository);
    await new AcpSessionStorage(path.join(store.directory, 'acp'), await resolveAcpBinding(store, taskId)).remove();
    this.log.write('info', 'acp.records.deleted', { task: taskId });
  }

  async forgetTask(repository: string, taskId: string) {
    const key = this.key(repository, taskId);
    this.prewarmedBindings.delete(key);
    const entry = this.entries.get(key);
    if (!entry) return;
    const panel = entry.panel;
    this.detach(entry);
    panel?.dispose();
    clearTimeout(entry.renderTimer);
    await entry.session.close();
    await entry.tools?.close();
    await rm(entry.editsFile, { force: true });
    await entry.draftSave;
    await this.context.workspaceState.update(entry.draftKey, undefined);
    await this.context.workspaceState.update(`${entry.draftKey}:view`, undefined);
    this.entries.delete(key);
    this.changed();
  }

  show(repository: string, taskId: string, location: ChatSurface['location'] = 'sidebar') {
    // Serialize only presentation changes; background turns and permission answers stay independent.
    const opening = this.transition.then(async () => {
      const sidebar = location === 'sidebar' && !this.sidebar ? this.openSidebar() : undefined;
      let entry: Conversation;
      try {
        entry = await this.ensure(repository, taskId);
      } catch (error) {
        void sidebar?.catch(() => undefined);
        throw error;
      }
      if (entry.surface?.location === location) {
        if (location === 'sidebar') (this.sidebar ?? (await sidebar))?.show(false);
        else entry.panel?.reveal(vscode.ViewColumn.Beside);
        this.render(entry);
        this.start(entry);
        return;
      }
      if (location === 'sidebar') {
        if (!this.sidebar) this.start(entry);
        // The view can be disposed while the conversation was being prepared.
        const view = this.sidebar ?? (await (sidebar ?? this.openSidebar()));
        if (this.sidebarEntry) await this.release(this.sidebarEntry);
        await this.release(entry);
        if (this.closed) return;
        this.sidebarEntry = entry;
        this.mount(entry, view.webview, location);
        view.show(false);
      } else {
        await this.release(entry);
        if (this.closed) return;
        const panel = vscode.window.createWebviewPanel('warden.agent', `${entry.binding.title} · Agent`, vscode.ViewColumn.Beside, {
          enableScripts: true,
          retainContextWhenHidden: true,
        });
        entry.panel = panel;
        const surface = this.mount(entry, panel.webview, location);
        let visible = panel.visible;
        const visibility = panel.onDidChangeViewState(() => {
          const opened = panel.visible && !visible;
          visible = panel.visible;
          if (opened && entry.surface === surface && !surface.capture) this.start(entry);
        });
        const listener = panel.webview.onDidReceiveMessage((message: unknown) => void this.receive(entry, surface, message));
        const disposal = panel.onDidDispose(() => {
          if (entry.panel === panel) this.detach(entry);
          visibility.dispose();
          listener.dispose();
          disposal.dispose();
        });
        this.initializeWebview(panel.webview);
      }
      void vscode.commands.executeCommand('setContext', 'warden.chatInSidebar', !!this.sidebarEntry);
      this.start(entry);
    });
    this.transition = opening.catch(() => {});
    return opening;
  }

  private async connect(entry: Conversation, requestedId?: string) {
    if (this.deleting.has(this.key(entry.binding.repository, entry.binding.taskId))) throw new Error('This task is being deleted.');
    // The saved status also covers a window reloaded after the edits were applied.
    if (entry.edits.snapshot().finished || (await entry.store.task(entry.binding.taskId)).status === 'applied')
      throw new Error('This task is finished. Its edits were applied.');
    if (entry.api) return entry.session.connect();
    const snapshot = entry.session.snapshot();
    const profileId = requestedId ?? snapshot.record.profileId ?? this.defaultProfileId();
    if (!profileId) throw new Error('Connect an agent with Warden: Configure ACP first.');
    const profile = this.conversationProfile(entry, profileId);
    if (entry.connecting) {
      this.log.write('debug', 'acp.connection.reused', { task: entry.binding.taskId, pending: true });
      await entry.connecting;
      this.conversationProfile(entry, profileId);
      return;
    }
    if (snapshot.status === 'connected') {
      this.log.write('debug', 'acp.connection.reused', { task: entry.binding.taskId, pending: false });
      return;
    }
    const connecting = (async () => {
      if (snapshot.status === 'error') await entry.session.disconnect();
      await entry.session.connect(profile, { resume: !!snapshot.record.sessionId });
    })();
    entry.connecting = connecting;
    try {
      await connecting;
    } finally {
      if (entry.connecting === connecting) entry.connecting = undefined;
    }
  }

  private start(entry: Conversation) {
    if (this.closed || entry.connecting || !['disconnected', 'error'].includes(entry.session.currentStatus())) return;
    // Showing a view must not end work: after a cancellation that the agent never confirmed the
    // label is `error` but the turn and its process are alive. Only End Agent Process stops them.
    if (entry.sending || entry.session.hasOpenTurn()) return;
    entry.error = undefined;
    // Opening a chat prepares its session without blocking navigation or sending the draft.
    void this.connect(entry)
      .catch((error: unknown) => {
        this.log.write('error', 'acp.conversation.prepare.failed', { task: entry.binding.taskId, ...diagnosticError(error) });
        entry.error = acpErrorMessage(error);
      })
      .finally(() => {
        this.changed();
        this.render(entry);
      });
  }

  async expand() {
    const entry = this.sidebarEntry;
    if (entry) await this.show(entry.binding.repository, entry.binding.taskId, 'editor');
  }

  private openSidebar() {
    return new Promise<vscode.WebviewView>((resolve, reject) => {
      let finished = false;
      const finish = (error?: Error, view?: vscode.WebviewView) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.sidebarWaiter = undefined;
        if (error) reject(error);
        else if (view) resolve(view);
      };
      const timer = setTimeout(() => finish(new Error('Task Chat is unavailable. Reopen the view and try again.')), 10_000);
      this.sidebarWaiter = { resolve: (view) => finish(undefined, view), reject: (error) => finish(error) };
      // The focus command can return before VS Code resolves the contributed webview.
      void vscode.commands.executeCommand('warden.taskChat.focus').then(undefined, (error: Error) => finish(error));
    });
  }

  private resolveSidebar(view: vscode.WebviewView) {
    this.sidebar = view;
    this.initializeWebview(view.webview);
    const listener = view.webview.onDidReceiveMessage((message: unknown) => {
      const entry = this.sidebarEntry;
      if (entry?.surface) void this.receive(entry, entry.surface, message);
      else this.renderEmpty();
    });
    const visibility = view.onDidChangeVisibility(() => {
      const entry = this.sidebarEntry;
      if (view.visible && entry && !entry.surface?.capture) this.start(entry);
    });
    const disposal = view.onDidDispose(() => {
      if (this.sidebar === view) {
        if (this.sidebarEntry) this.detach(this.sidebarEntry);
        this.sidebar = undefined;
      }
      visibility.dispose();
      listener.dispose();
      disposal.dispose();
    });
    this.sidebarWaiter?.resolve(view);
  }

  private initializeWebview(webview: vscode.Webview) {
    const root = vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview');
    webview.options = { enableScripts: true, localResourceRoots: [root] };
    const nonce = randomBytes(24).toString('base64');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(root, 'index.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(root, 'index.css'));
    webview.html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${style}"><title>Task Chat</title></head><body><div id="root"></div><script nonce="${nonce}" src="${script}"></script></body></html>`;
  }

  private mount(entry: Conversation, webview: vscode.Webview, location: ChatSurface['location']) {
    this.log.write('debug', 'acp.view.mounted', { task: entry.binding.taskId, location });
    entry.panelId = randomUUID();
    const draft = entry.draft.snapshot();
    const submitted = entry.submittedDraft?.version === draft.draftVersion && entry.submittedDraft?.revision === draft.draftRevision;
    entry.draft.resetPanel();
    entry.submittedDraft = submitted ? { version: draft.draftVersion, revision: 0 } : undefined;
    entry.surface = { webview, location, ready: false };
    this.render(entry);
    return entry.surface;
  }

  private async receive(entry: Conversation, surface: ChatSurface, message: unknown) {
    if (entry.surface !== surface || this.closed) {
      this.log.write('trace', 'acp.view.message.ignored', { reason: 'inactive_surface', task: entry.binding.taskId });
      return;
    }
    try {
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid conversation view message.');
      const envelope = message as Record<string, unknown>;
      if (envelope.type === 'ready') {
        this.render(entry);
        return;
      }
      // A switched-out view can still deliver queued messages. Never route them to its replacement.
      if (envelope.type !== 'acp-action' || envelope.panelId !== entry.panelId) return;
      const action = parseAcpAction(envelope.action);
      if (!['draft', 'view-state', 'view-ready'].includes(action.type))
        this.log.write('debug', 'acp.view.action', { task: entry.binding.taskId, action: action.type });
      if (surface.capture && !['draft', 'view-state', 'view-ready'].includes(action.type)) return;
      await this.handle(entry, action);
    } catch (error) {
      this.log.write('error', 'acp.view.action.failed', { task: entry.binding.taskId, ...diagnosticError(error) });
      entry.error = acpErrorMessage(error);
      surface.capture?.finish(new Error(entry.error));
      this.changed();
      this.render(entry);
    }
  }

  private async release(entry: Conversation) {
    const surface = entry.surface;
    if (!surface) return;
    if (surface.ready) {
      // Wait for local edits and reading position before invalidating this view's routing token.
      await new Promise<void>((resolve, reject) => {
        const id = randomUUID();
        let finished = false;
        const timer = setTimeout(() => finish(new Error('Task Chat did not save its view. Try switching again.')), 3000);
        const finish = (error?: Error) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          surface.capture = undefined;
          if (error) {
            void surface.webview.postMessage({ type: 'acp-resume', panelId: entry.panelId });
            reject(error);
          } else resolve();
        };
        surface.capture = { id, finish };
        if (surface.location === 'sidebar' && !this.sidebar?.visible) this.sidebar?.show(true);
        else if (entry.panel && !entry.panel.visible) entry.panel.reveal(entry.panel.viewColumn, true);
        void surface.webview.postMessage({ type: 'acp-capture', panelId: entry.panelId, requestId: id }).then(
          (delivered) => {
            if (!delivered) finish(new Error('Task Chat is not ready. Reopen it before switching.'));
          },
          (error: Error) => finish(error),
        );
      });
    }
    const panel = entry.panel;
    this.detach(entry);
    panel?.dispose();
  }

  private detach(entry: Conversation) {
    entry.surface?.capture?.finish();
    entry.surface = undefined;
    entry.panel = undefined;
    if (this.sidebarEntry === entry) {
      this.sidebarEntry = undefined;
      this.renderEmpty();
      void vscode.commands.executeCommand('setContext', 'warden.chatInSidebar', false);
    }
  }

  private renderEmpty() {
    void this.sidebar?.webview.postMessage({ type: 'acp-empty' });
  }

  private scheduleRender(entry: Conversation) {
    if (entry.renderTimer || this.closed) return;
    entry.renderTimer = setTimeout(() => {
      entry.renderTimer = undefined;
      this.render(entry);
    }, 40);
  }
  private render(entry: Conversation) {
    if (!entry.surface || this.closed) return;
    const snapshot = entry.session.snapshot();
    let profiles: AcpModel['profiles'] = [];
    let error = entry.error ?? snapshot.error;
    try {
      profiles = entry.api ? [{ id: API_PROFILE_ID, label: entry.api.model }] : this.profiles().map(({ id, label }) => ({ id, label }));
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const model: AcpModel = {
      ...snapshot,
      error,
      panelId: entry.panelId,
      profiles,
      defaultProfileId: entry.api ? API_PROFILE_ID : this.defaultProfileId(),
      sending: entry.sending,
      submittedDraft: entry.submittedDraft,
      ...entry.draft.snapshot(),
      presentation: entry.surface.location,
      viewState: entry.viewState,
    };
    void entry.surface.webview.postMessage({ type: 'acp-model', model });
  }
  private saveDraft(entry: Conversation) {
    const text = entry.draft.text;
    entry.draftSave = entry.draftSave.catch(() => {}).then(() => this.context.workspaceState.update(entry.draftKey, text));
    void entry.draftSave.catch(this.report);
  }

  private async handle(entry: Conversation, action: AcpAction) {
    if (!['draft', 'view-state', 'view-ready'].includes(action.type) && this.deleting.has(this.key(entry.binding.repository, entry.binding.taskId)))
      throw new Error('This task is being deleted.');
    if (this.closed) return;
    if (action.type === 'view-ready') {
      if (entry.surface) entry.surface.ready = true;
      return;
    }
    if (action.type === 'view-state') {
      entry.viewState = { scrollTop: action.scrollTop, followOutput: action.followOutput, profileId: action.profileId };
      entry.draftSave = entry.draftSave.catch(() => {}).then(() => this.context.workspaceState.update(`${entry.draftKey}:view`, entry.viewState));
      void entry.draftSave.catch(this.report);
      if (action.requestId === entry.surface?.capture?.id) entry.surface?.capture?.finish();
      return;
    }
    if (action.type === 'open-sidebar') {
      await this.show(entry.binding.repository, entry.binding.taskId, 'sidebar');
      return;
    }
    if (action.type === 'draft') {
      entry.draft.update(action);
      this.saveDraft(entry);
      this.render(entry);
      return;
    }
    if (action.type === 'configure') {
      await this.configureAgents();
      return;
    }
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace first.');
    entry.error = undefined;
    this.changed();
    const session = entry.session;
    switch (action.type) {
      case 'send': {
        if (entry.sending || !action.text.trim()) throw new Error('Wait for the current response or stop this turn first.');
        // Checked before the draft is taken, so a refused message stays in the input.
        const blocked = this.blocked(entry.binding.repository, entry.binding.taskId);
        if (blocked) throw new Error(blocked);
        const submission = entry.draft.begin(action);
        entry.submittedDraft = { version: entry.draft.snapshot().draftVersion, revision: action.revision };
        entry.sending = true;
        this.saveDraft(entry);
        this.render(entry);
        try {
          await this.connect(entry, action.profileId);
          await session.send(submission.text);
          const record = session.snapshot().record;
          if (!record.interrupted && entry.draft.complete(submission.mutation)) this.saveDraft(entry);
        } finally {
          entry.sending = false;
          entry.submittedDraft = undefined;
        }
        break;
      }
      case 'connect':
        await this.connect(entry, action.profileId);
        break;
      case 'cancel':
        await session.cancel();
        break;
      case 'new':
        if (entry.sending || ['connecting', 'running', 'waiting_permission', 'cancelling', 'resetting'].includes(session.snapshot().status))
          throw new Error('Stop and disconnect the current session first.');
        await session.disconnect();
        await session.newConversation();
        await this.connect(entry);
        break;
      case 'permission':
        await validateAcpBinding(entry.store, entry.binding);
        await session.respondPermission(action.requestId, action.optionId);
        break;
      case 'authenticate':
        await session.authenticate(action.methodId);
        break;
      case 'set-config':
        await session.setConfigOption(action.configId, action.value);
        break;
      case 'set-mode':
        await session.setMode(action.modeId);
        break;
      case 'open-file':
        await validateAcpBinding(entry.store, entry.binding);
        await this.openFile(entry.binding, action.reference);
        break;
    }
    this.render(entry);
  }

  activity(repository: string, taskId: string) {
    const entry = this.entries.get(this.key(repository, taskId));
    const status = entry?.session.currentStatus();
    return status === 'waiting_permission'
      ? 'Agent: Permission Required'
      : entry?.error || status === 'error'
        ? 'Agent: Session Error'
        : status === 'running'
          ? 'Agent: Responding'
          : status === 'connecting'
            ? 'Agent: Connecting'
            : status === 'cancelling'
              ? 'Agent: Stopping'
              : undefined;
  }

  async append(repository: string, taskId: string, excerpt: string) {
    await this.show(repository, taskId);
    const entry = this.entries.get(this.key(repository, taskId));
    if (!entry) return;
    entry.draft.append(excerpt);
    this.saveDraft(entry);
    this.render(entry);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.prewarmedBindings.clear();
    this.sidebarWaiter?.reject(new Error('The Warden session is closed.'));
    await Promise.allSettled([...this.opening.values()]);
    await Promise.allSettled(
      [...this.entries.values()].map(async (entry) => {
        clearTimeout(entry.renderTimer);
        const panel = entry.panel;
        this.detach(entry);
        panel?.dispose();
        await entry.session.close();
        await entry.tools?.close();
        await entry.draftSave;
      }),
    );
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}
