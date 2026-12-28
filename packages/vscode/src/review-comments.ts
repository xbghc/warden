import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import type { Documents, Snapshot } from './documents.js';
import { extractCommentSnippet, type ReviewCommentInput } from '@warden/engine';

interface ResolvedTarget {
  folder: string;
  taskId: string;
  runId: string;
  path: string;
  side: 'current' | 'proposed';
}

interface TrackedThread {
  id: string;
  folder: string;
  taskId: string;
  runId: string;
  thread: vscode.CommentThread;
  comment: vscode.Comment;
  status: 'queued' | 'sent';
}

/**
 * Native inline commenting inside `vscode.diff` review editors. Comments send immediately when the
 * candidate's submission is waiting, or queue on that candidate run while its agent is working and
 * flush as soon as that agent calls `submit` again.
 */
export class ReviewComments implements vscode.CommentingRangeProvider, vscode.Disposable {
  private readonly controller: vscode.CommentController;
  private readonly threads = new Map<string, TrackedThread>();

  constructor(
    private readonly documents: Documents,
    private readonly canCommentTask: (folder: string, taskId: string, runId: string) => boolean,
    private readonly submitComment: (
      folder: string,
      taskId: string,
      comment: ReviewCommentInput,
      runId: string,
    ) => Promise<'sent' | 'queued'> | 'sent' | 'queued',
    private readonly cancelQueuedComment: (folder: string, taskId: string, commentId: string, runId: string) => Promise<boolean> | boolean,
  ) {
    this.controller = vscode.comments.createCommentController('warden-review', 'Warden Review');
    this.controller.commentingRangeProvider = this;
    this.controller.options = {
      prompt: 'Send comment to agent…',
      placeHolder: 'Tell the agent what to change here (sends immediately, or queues while the agent is working)…',
    };
  }

  private fromSnapshot(snapshot: Snapshot | undefined, overrideSide?: 'current' | 'proposed'): ResolvedTarget | undefined {
    if (!snapshot?.folder || !snapshot.taskId) return undefined;
    return {
      folder: snapshot.folder,
      taskId: snapshot.taskId,
      runId: snapshot.runId ?? 'run-1',
      path: snapshot.path,
      side: overrideSide ?? (snapshot.side === 'base' ? 'current' : 'proposed'),
    };
  }

  private findDiffCounterpart(fileUri: vscode.Uri): vscode.Uri | undefined {
    const target = fileUri.toString();
    const active = vscode.window.tabGroups.activeTabGroup?.activeTab;
    if (active?.input instanceof vscode.TabInputTextDiff && active.input.original.toString() === target && active.input.modified.scheme === 'warden-review') {
      return active.input.modified;
    }
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        if (input instanceof vscode.TabInputTextDiff && input.original.toString() === target && input.modified.scheme === 'warden-review') {
          return input.modified;
        }
      }
    }
    return undefined;
  }

  async resolveTarget(uri: vscode.Uri): Promise<ResolvedTarget | undefined> {
    if (uri.scheme === 'warden-review') {
      const snapshot = this.documents.peek(uri) ?? (await this.documents.snapshot(uri).catch(() => undefined));
      return this.fromSnapshot(snapshot);
    }
    if (uri.scheme === 'file') {
      const modified = this.findDiffCounterpart(uri);
      if (!modified) return undefined;
      const snapshot = this.documents.peek(modified) ?? (await this.documents.snapshot(modified).catch(() => undefined));
      return this.fromSnapshot(snapshot, 'current');
    }
    return undefined;
  }

  async provideCommentingRanges(document: vscode.TextDocument): Promise<vscode.Range[]> {
    const target = await this.resolveTarget(document.uri);
    if (!target || !this.canCommentTask(target.folder, target.taskId, target.runId)) return [];
    return [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)];
  }

  createThread(uri: vscode.Uri, range: vscode.Range): vscode.CommentThread {
    return this.controller.createCommentThread(uri, range, []);
  }

  async submitReply(reply: vscode.CommentReply | undefined): Promise<'sent' | 'queued'> {
    if (!reply?.thread) throw new Error('Select lines in a review diff first.');
    const body = reply.text.trim();
    if (!body) throw new Error('Enter a review comment first.');
    const target = await this.resolveTarget(reply.thread.uri);
    if (!target) throw new Error('This editor is no longer linked to an active review.');

    const document = await vscode.workspace.openTextDocument(reply.thread.uri);
    const range = reply.thread.range ?? new vscode.Range(0, 0, 0, 0);
    const startLine = range.start.line + 1;
    const endLine = range.end.line + (range.end.character === 0 && range.end.line > range.start.line ? 0 : 1);
    const snippet = extractCommentSnippet(document.getText(), startLine, endLine);
    const id = randomUUID();

    const status = await this.submitComment(
      target.folder,
      target.taskId,
      {
        id,
        path: target.path,
        startLine,
        endLine,
        side: target.side,
        snippet,
        body,
      },
      target.runId,
    );

    const comment: vscode.Comment = {
      body: new vscode.MarkdownString(body),
      mode: vscode.CommentMode.Preview,
      author: { name: 'Review Comment' },
      label: status === 'sent' ? 'Sent to agent' : 'Queued · waiting for agent',
      contextValue: status === 'queued' ? 'wardenQueuedComment' : 'wardenSentComment',
    };
    const tracked: TrackedThread = {
      id,
      folder: target.folder,
      taskId: target.taskId,
      runId: target.runId,
      thread: reply.thread,
      comment,
      status,
    };
    this.threads.set(id, tracked);
    this.applyThreadPresentation(tracked);
    return status;
  }

  private applyThreadPresentation(tracked: TrackedThread) {
    const sent = tracked.status === 'sent';
    tracked.comment.label = sent ? 'Sent to agent' : 'Queued · waiting for agent';
    tracked.comment.contextValue = sent ? 'wardenSentComment' : 'wardenQueuedComment';
    tracked.thread.comments = [tracked.comment];
    tracked.thread.canReply = false;
    tracked.thread.contextValue = sent ? 'wardenSentComment' : 'wardenQueuedComment';
    tracked.thread.label = sent ? 'Sent to agent' : 'Queued · sends when agent returns';
    tracked.thread.state = sent ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
    tracked.thread.collapsibleState = sent ? vscode.CommentThreadCollapsibleState.Collapsed : vscode.CommentThreadCollapsibleState.Expanded;
  }

  async deleteQueued(target: vscode.CommentThread | vscode.Comment | string | undefined): Promise<boolean> {
    const tracked = [...this.threads.values()].find((item) => item.id === target || item.thread === target || item.comment === target);
    if (tracked?.status !== 'queued') return false;
    const removed = await this.cancelQueuedComment(tracked.folder, tracked.taskId, tracked.id, tracked.runId);
    if (!removed) {
      tracked.status = 'sent';
      this.applyThreadPresentation(tracked);
      return false;
    }
    this.threads.delete(tracked.id);
    tracked.thread.dispose();
    return true;
  }

  /**
   * Transitions any tracked `'queued'` thread no longer present in `activeQueuedIds` to `'sent'`,
   * covering comments flushed by a foreign CLI or `warden rpc` worker process.
   */
  syncQueued(folder: string, taskId: string, runId: string, activeQueuedIds: ReadonlySet<string>) {
    for (const tracked of this.threads.values()) {
      if (tracked.folder !== folder || tracked.taskId !== taskId || tracked.runId !== runId || tracked.status !== 'queued') continue;
      if (!activeQueuedIds.has(tracked.id)) {
        tracked.status = 'sent';
        this.applyThreadPresentation(tracked);
      }
    }
  }

  markSent(folder: string, taskId: string, commentIds: readonly string[], runId?: string) {
    const ids = new Set(commentIds);
    for (const id of ids) {
      const tracked = this.threads.get(id);
      if (!tracked || tracked.folder !== folder || tracked.taskId !== taskId) continue;
      if (runId !== undefined && tracked.runId !== runId) continue;
      tracked.status = 'sent';
      this.applyThreadPresentation(tracked);
    }
  }

  /** Disposes addressed comments once a revised submission arrives for review. */
  clearSent(folder: string, taskId: string, runId?: string) {
    for (const [id, tracked] of this.threads) {
      if (tracked.folder !== folder || tracked.taskId !== taskId || tracked.status !== 'sent') continue;
      if (runId !== undefined && tracked.runId !== runId) continue;
      this.threads.delete(id);
      tracked.thread.dispose();
    }
  }

  /** Disposes threads of a candidate run or an entire task whose session has ended. */
  clearTask(folder: string, taskId: string, runId?: string) {
    for (const [id, tracked] of this.threads) {
      if (tracked.folder !== folder || tracked.taskId !== taskId) continue;
      if (runId !== undefined && tracked.runId !== runId) continue;
      this.threads.delete(id);
      tracked.thread.dispose();
    }
  }

  dispose() {
    for (const tracked of this.threads.values()) tracked.thread.dispose();
    this.threads.clear();
    this.controller.dispose();
  }
}
