import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Task } from '@warden/shared';
import type { WorkbenchState } from './model.js';

export type SidebarNode =
  | { kind: 'task'; task: Task }
  | { kind: 'file'; task: Task; path: string; create: boolean }
  | { kind: 'notice'; task: Task; message: string };

const dragType = 'application/vnd.code.tree.warden.task';

/** Tasks in the user's order. A task waiting for review expands into the files it would change. */
export class Sidebar implements vscode.TreeDataProvider<SidebarNode>, vscode.TreeDragAndDropController<SidebarNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<SidebarNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  readonly dragMimeTypes = [dragType];
  readonly dropMimeTypes = [dragType];
  readonly view: vscode.TreeView<SidebarNode>;
  private drag?: { taskId: string; nonce: string };
  private signature?: string;

  constructor(
    private readonly state: () => WorkbenchState,
    private readonly files: (task: Task) => Promise<SidebarNode[]>,
    private readonly move: (taskId: string, before: string | null) => Promise<unknown>,
  ) {
    this.view = vscode.window.createTreeView('warden.task', { treeDataProvider: this, dragAndDropController: this });
  }

  refresh() {
    const state = this.state();
    const message =
      state.errors
        .filter((error) => error.scope === 'tasks' || error.scope === 'load')
        .map((error) => error.message)
        .join('\n') || undefined;
    if (this.view.message !== message) this.view.message = message;
    const badge = state.reviewing.length ? { value: state.reviewing.length, tooltip: `${state.reviewing.length} waiting for review` } : undefined;
    if (this.view.badge?.value !== badge?.value) this.view.badge = badge;
    // Invalidating an unchanged tree makes VS Code reload expanded rows and show progress.
    const signature = JSON.stringify([state.folder, state.ready, state.tasks, state.reviewing, state.activity, state.errors]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.changed.fire(undefined);
  }

  async getChildren(node?: SidebarNode): Promise<SidebarNode[]> {
    const state = this.state();
    if (!state.ready || !state.folder) return [];
    if (!node) return state.tasks.map((task) => ({ kind: 'task', task }));
    return node.kind === 'task' && state.reviewing.includes(node.task.id) ? this.files(node.task) : [];
  }

  getParent(node: SidebarNode): SidebarNode | undefined {
    return node.kind === 'task' ? undefined : { kind: 'task', task: node.task };
  }

  getTreeItem(node: SidebarNode): vscode.TreeItem {
    const state = this.state();
    if (node.kind === 'task') {
      const task = state.tasks.find((row) => row.id === node.task.id) ?? node.task;
      const reviewing = state.reviewing.includes(task.id);
      const errors = state.errors.filter((error) => error.scope === `task:${task.id}`);
      const item = new vscode.TreeItem(task.title, reviewing ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
      item.id = `task:${task.id}`;
      item.contextValue = `wardenTask:${task.status}${reviewing ? ':review' : ''}`;
      item.description = errors.length ? 'Failed' : reviewing ? 'Review' : task.status === 'applied' ? 'Applied' : state.activity[task.id];
      item.tooltip = [
        task.title,
        task.agent.kind === 'anthropic' ? `Anthropic API · ${task.agent.model}` : 'ACP agent',
        ...errors.map((error) => error.message),
      ].join('\n');
      item.iconPath = new vscode.ThemeIcon(
        errors.length
          ? 'warning'
          : reviewing
            ? 'git-pull-request'
            : task.status === 'applied'
              ? 'pass'
              : state.activity[task.id]
                ? 'comment-discussion'
                : 'circle-outline',
      );
      item.command = { command: 'warden.selectTask', title: 'Open Task Chat', arguments: [node] };
      return item;
    }
    if (node.kind === 'file') {
      const directory = path.posix.dirname(node.path);
      const item = new vscode.TreeItem(path.posix.basename(node.path));
      item.id = `file:${node.task.id}:${node.path}`;
      item.description = [directory === '.' ? undefined : directory, node.create ? 'New' : undefined].filter(Boolean).join(' · ');
      item.tooltip = node.path;
      item.contextValue = 'wardenFile';
      item.iconPath = new vscode.ThemeIcon(node.create ? 'diff-added' : 'diff');
      item.command = { command: 'warden.openDiff', title: 'View Diff', arguments: [node] };
      return item;
    }
    const item = new vscode.TreeItem(node.message);
    item.id = `notice:${node.task.id}:${node.message}`;
    item.tooltip = node.message;
    item.iconPath = new vscode.ThemeIcon('warning');
    return item;
  }

  handleDrag(source: readonly SidebarNode[], transfer: vscode.DataTransfer, token: vscode.CancellationToken) {
    this.drag = undefined;
    const node = source[0];
    if (token.isCancellationRequested || source.length !== 1 || node?.kind !== 'task') return;
    this.drag = { taskId: node.task.id, nonce: randomUUID() };
    transfer.set(dragType, new vscode.DataTransferItem(JSON.stringify(this.drag)));
  }

  async handleDrop(target: SidebarNode | undefined, transfer: vscode.DataTransfer, token: vscode.CancellationToken) {
    const drag = this.drag;
    const value = await transfer.get(dragType)?.asString();
    // A payload from another window names a task this list may not hold.
    if (!drag || token.isCancellationRequested || value !== JSON.stringify(drag)) return;
    this.drag = undefined;
    await this.move(drag.taskId, target?.task.id ?? null);
  }

  dispose() {
    this.view.dispose();
    this.changed.dispose();
  }
}
