import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { Task } from '@warden/shared';
import type { WorkbenchState } from './model.js';
import {
  buildWorkbenchViewModel,
  onBranch,
  parseWorkbenchClientMessage,
  type TaskPreviewSummary,
  type WorkbenchClientMessage,
  type WorkbenchHostMessage,
  type WorkbenchViewModel,
} from './webview/protocol.js';

export { onBranch };

/**
 * The Structured Review Cards workbench view (`warden.task`): a compact inline composer card,
 * segmented status tabs (`Active`, `Review`, `Applied`, `Branches`) and structured task cards.
 */
export class Sidebar implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly registration: vscode.Disposable;
  private readonly listeners: vscode.Disposable[] = [];
  private view?: vscode.WebviewView;
  private ready = false;
  private signature?: string;
  private generation = 0;
  private composerDraftValue = '';
  private pendingPrefill?: string;
  private pendingFocus = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly state: () => WorkbenchState,
    private readonly setupRequired: () => boolean,
    private readonly waitingElsewhere: () => ReadonlySet<string>,
    private readonly preview: (task: Task, runId?: string) => Promise<TaskPreviewSummary>,
    private readonly onAction: (action: WorkbenchClientMessage) => Promise<void>,
    private readonly onInvalidMessage: (error: unknown) => void,
  ) {
    this.registration = vscode.window.registerWebviewViewProvider('warden.task', this, {
      webviewOptions: { retainContextWhenHidden: true },
    });
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.disposeViewListeners();
    this.view = webviewView;
    this.ready = false;
    this.signature = undefined;
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [dist] };
    const nonce = randomBytes(24).toString('base64');
    const styleUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
    const scriptUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js'));
    webviewView.webview.html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webviewView.webview.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${styleUri}"><title>Warden</title></head><body><div id="root"></div><script nonce="${nonce}" src="${scriptUri}"></script></body></html>`;

    this.listeners.push(
      webviewView.webview.onDidReceiveMessage((raw: unknown) => void this.receive(raw)),
      webviewView.onDidDispose(() => {
        if (this.view === webviewView) {
          this.view = undefined;
          this.ready = false;
          this.signature = undefined;
        }
        this.disposeViewListeners();
      }),
    );
    this.syncBadge(this.state());
  }

  async receive(raw: unknown): Promise<void> {
    let action: WorkbenchClientMessage;
    try {
      action = parseWorkbenchClientMessage(raw);
    } catch (error) {
      this.onInvalidMessage(error);
      return;
    }
    if (action.type === 'ready') {
      this.ready = true;
      this.signature = undefined;
      await this.refresh();
      this.flushPendingComposer();
      return;
    }
    await this.onAction(action);
  }

  post(message: WorkbenchHostMessage) {
    if (message.type === 'task-created') this.composerDraftValue = '';
    if (this.view && this.ready) void this.view.webview.postMessage(message);
  }

  async focusComposer() {
    this.pendingFocus = true;
    await vscode.commands.executeCommand('warden.task.focus');
    this.flushPendingComposer();
  }

  async prefillComposer(prompt: string) {
    this.composerDraftValue = prompt;
    this.pendingPrefill = prompt;
    this.pendingFocus = false;
    await vscode.commands.executeCommand('warden.task.focus');
    this.flushPendingComposer();
  }

  get composerDraft(): string {
    return this.composerDraftValue;
  }

  private flushPendingComposer() {
    if (!this.view || !this.ready) return;
    if (this.pendingPrefill !== undefined) {
      const prompt = this.pendingPrefill;
      this.pendingPrefill = undefined;
      this.pendingFocus = false;
      void this.view.webview.postMessage({ type: 'prefill-composer', prompt } satisfies WorkbenchHostMessage);
    } else if (this.pendingFocus) {
      this.pendingFocus = false;
      void this.view.webview.postMessage({ type: 'focus-composer' } satisfies WorkbenchHostMessage);
    }
  }

  private syncBadge(state: WorkbenchState) {
    if (!this.view) return;
    const badge = state.reviewing.length ? { value: state.reviewing.length, tooltip: `${state.reviewing.length} waiting for review` } : undefined;
    if (this.view.badge?.value !== badge?.value) this.view.badge = badge;
  }

  async latestModel(): Promise<WorkbenchViewModel> {
    const state = this.state();
    const previews = new Map<string, TaskPreviewSummary>();
    const candidatePreviews = new Map<string, TaskPreviewSummary>();
    if (state.ready && state.folder) {
      const jobs: Promise<void>[] = [];
      for (const task of state.tasks) {
        const taskCandidates = state.candidates?.[task.id];
        if (taskCandidates?.length) {
          for (const cand of taskCandidates) {
            if (cand.reviewing) {
              jobs.push(
                this.preview(task, cand.runId).then((summary) => {
                  candidatePreviews.set(`${task.id}:${cand.runId}`, summary);
                }),
              );
            }
          }
        } else if (state.reviewing.includes(task.id)) {
          jobs.push(
            this.preview(task).then((summary) => {
              previews.set(task.id, summary);
            }),
          );
        }
      }
      await Promise.all(jobs);
    }
    return buildWorkbenchViewModel(state, {
      setupRequired: this.setupRequired(),
      previews,
      candidatePreviews,
      waitingElsewhere: this.waitingElsewhere(),
    });
  }

  refresh(): Promise<WorkbenchViewModel> {
    const current = this.state();
    this.syncBadge(current);
    const generation = ++this.generation;
    const pending = this.latestModel().then((model) => {
      if (generation === this.generation && this.view && this.ready) {
        const signature = JSON.stringify(model);
        if (signature !== this.signature) {
          this.signature = signature;
          void this.view.webview.postMessage({ type: 'state', state: model } satisfies WorkbenchHostMessage);
        }
      }
      return model;
    });
    return pending;
  }

  get resolvedView(): vscode.WebviewView | undefined {
    return this.view;
  }

  private disposeViewListeners() {
    for (const disposable of this.listeners.splice(0)) disposable.dispose();
  }

  dispose() {
    this.disposeViewListeners();
    this.registration.dispose();
  }
}
