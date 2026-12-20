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

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly state: () => WorkbenchState,
    private readonly setupRequired: () => boolean,
    private readonly waitingElsewhere: () => ReadonlySet<string>,
    private readonly preview: (task: Task) => Promise<TaskPreviewSummary>,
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
      return;
    }
    await this.onAction(action);
  }

  post(message: WorkbenchHostMessage) {
    if (this.view && this.ready) void this.view.webview.postMessage(message);
  }

  async focusComposer() {
    await vscode.commands.executeCommand('warden.task.focus');
    this.post({ type: 'focus-composer' });
  }

  private syncBadge(state: WorkbenchState) {
    if (!this.view) return;
    const badge = state.reviewing.length ? { value: state.reviewing.length, tooltip: `${state.reviewing.length} waiting for review` } : undefined;
    if (this.view.badge?.value !== badge?.value) this.view.badge = badge;
  }

  async latestModel(): Promise<WorkbenchViewModel> {
    const state = this.state();
    const previews = new Map<string, TaskPreviewSummary>();
    if (state.ready && state.folder) {
      const reviewingTasks = state.tasks.filter((task) => state.reviewing.includes(task.id));
      await Promise.all(
        reviewingTasks.map(async (task) => {
          previews.set(task.id, await this.preview(task));
        }),
      );
    }
    return buildWorkbenchViewModel(state, {
      setupRequired: this.setupRequired(),
      previews,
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
