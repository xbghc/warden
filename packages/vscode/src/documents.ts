import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';

export interface SnapshotMeta {
  folder: string;
  taskId: string;
  runId?: string;
  side: 'base' | 'proposed';
}

export interface Snapshot {
  content: string;
  path: string;
  folder?: string;
  taskId?: string;
  runId?: string;
  side?: 'base' | 'proposed';
}

/** Immutable or task-bound snapshots survive editor reloads without reading a newer working copy after completion. */
export class Documents implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly contents = new Map<string, Snapshot>();
  private readonly slots = new Map<string, { key: string; uri: vscode.Uri; meta: SnapshotMeta; path: string }>();
  private readonly didChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.didChange.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  private directory() {
    return vscode.Uri.joinPath(this.context.storageUri ?? this.context.globalStorageUri, 'reviews');
  }

  private slotKey(meta: SnapshotMeta, relativePath: string) {
    return JSON.stringify([meta.folder, meta.taskId, meta.runId ?? 'run-1', meta.side, relativePath]);
  }

  private key(uri: vscode.Uri) {
    const key = uri.path.split('/')[1];
    if (uri.scheme !== 'warden-review' || !key || !/^[a-f0-9-]{36}$/.test(key)) throw new Error('Invalid review snapshot.');
    return key;
  }

  peek(uri: vscode.Uri): Snapshot | undefined {
    try {
      const key = this.key(uri);
      const cached = this.contents.get(key);
      if (cached) return cached;
      const slot = [...this.slots.values()].find((entry) => entry.key === key);
      return slot ? { content: '', path: slot.path, ...slot.meta } : undefined;
    } catch {
      return undefined;
    }
  }

  async snapshot(uri: vscode.Uri): Promise<Snapshot> {
    const key = this.key(uri);
    const cached = this.contents.get(key);
    if (cached) return cached;
    try {
      const data = JSON.parse(
        Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(this.directory(), `${key}.json`))).toString('utf8'),
      ) as Snapshot;
      if (typeof data.content !== 'string' || typeof data.path !== 'string') throw new Error('invalid snapshot');
      this.contents.set(key, data);
      return data;
    } catch {
      throw new Error('This review snapshot is no longer available. Reopen the diff from the task.');
    }
  }

  async provideTextDocumentContent(uri: vscode.Uri) {
    return (await this.snapshot(uri)).content;
  }

  async add(name: string, content: string, relativePath: string, meta?: SnapshotMeta) {
    const normalized = meta ? { ...meta, runId: meta.runId ?? 'run-1' } : undefined;
    const existing = normalized ? this.slots.get(this.slotKey(normalized, relativePath)) : undefined;
    const key = existing?.key ?? randomUUID();
    const uri = existing?.uri ?? vscode.Uri.from({ scheme: 'warden-review', path: `/${key}/${name}` });
    const previous = this.contents.get(key)?.content;
    const snapshot: Snapshot = normalized ? { content, path: relativePath, ...normalized } : { content, path: relativePath };
    await vscode.workspace.fs.createDirectory(this.directory());
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(this.directory(), `${key}.json`), Buffer.from(JSON.stringify(snapshot)));
    this.contents.set(key, snapshot);
    if (normalized) this.slots.set(this.slotKey(normalized, relativePath), { key, uri, meta: normalized, path: relativePath });
    if (existing && previous !== content) this.didChange.fire(uri);
    return uri;
  }

  /** Refreshes open proposed-file snapshots in place when an active candidate run submits a revised edit list. */
  async refreshTask(folder: string, taskId: string, resolveContent: (relativePath: string, side: 'base' | 'proposed') => string | undefined, runId?: string) {
    await Promise.all(
      [...this.slots.values()].map(async ({ key, uri, meta, path: relativePath }) => {
        if (meta.folder !== folder || meta.taskId !== taskId) return;
        if (runId !== undefined && (meta.runId ?? 'run-1') !== runId) return;
        const next = resolveContent(relativePath, meta.side);
        if (next === undefined) return;
        const current = this.contents.get(key);
        if (current && current.content === next) return;
        const updated: Snapshot = { content: next, path: relativePath, ...meta };
        this.contents.set(key, updated);
        await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(this.directory(), `${key}.json`), Buffer.from(JSON.stringify(updated)));
        this.didChange.fire(uri);
      }),
    );
  }

  /** Freezes snapshots of a finished run or task so later runs or edits do not mutate closed review tabs. */
  releaseTask(folder: string, taskId: string, runId?: string) {
    for (const [slot, entry] of this.slots) {
      if (entry.meta.folder !== folder || entry.meta.taskId !== taskId) continue;
      if (runId !== undefined && (entry.meta.runId ?? 'run-1') !== runId) continue;
      this.slots.delete(slot);
    }
  }

  /**
   * Snapshots persist only so restored editors keep their exact review content. At startup, files
   * that no open tab references are removed, so copies of the user's files do not accumulate.
   */
  async prune() {
    const live = new Set(this.contents.keys());
    for (const group of vscode.window.tabGroups.all)
      for (const tab of group.tabs) {
        const input = tab.input;
        const uris = input instanceof vscode.TabInputTextDiff ? [input.original, input.modified] : input instanceof vscode.TabInputText ? [input.uri] : [];
        for (const uri of uris) if (uri.scheme === 'warden-review') live.add(uri.path.split('/')[1] ?? '');
      }
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(this.directory());
    } catch {
      return;
    }
    await Promise.all(
      entries
        .filter(([name, type]) => type === vscode.FileType.File && /^[a-f0-9-]{36}\.json$/.test(name) && !live.has(name.slice(0, -'.json'.length)))
        .map(([name]) => Promise.resolve(vscode.workspace.fs.delete(vscode.Uri.joinPath(this.directory(), name))).catch(() => undefined)),
    );
  }

  remove(uri: vscode.Uri) {
    if (uri.scheme === 'warden-review') this.contents.delete(this.key(uri));
  }

  async copyLocation() {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.scheme !== 'warden-review') return;
    const snapshot = await this.snapshot(editor.document.uri);
    const selection = editor.selection;
    const start = selection.start.line + 1;
    const end = selection.end.line + (selection.end.character === 0 && selection.end.line > selection.start.line ? 0 : 1);
    await vscode.env.clipboard.writeText(`${snapshot.path}:${start}${end > start ? `-${end}` : ''}`);
  }

  dispose() {
    this.didChange.dispose();
  }
}
