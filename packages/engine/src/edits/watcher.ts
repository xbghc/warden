import { watch, type FSWatcher } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { EditPreview } from './preview.js';
import { resolveInRoot } from './session.js';

export function previewSignature(preview: EditPreview): string {
  return preview.files.map((file) => `${file.path}\0${file.original ?? ''}\0${file.proposed ?? ''}`).join('\x1e');
}

/**
 * Watches the nearest existing ancestor directories of target files belonging to waiting review
 * submissions inside a workspace root, coalescing rapid filesystem events into a single debounced
 * callback without watching unrelated directories like `node_modules` or `.git`.
 */
export class ReviewFileWatcher {
  private readonly watchers = new Map<string, FSWatcher>();
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private syncGen = 0;
  private closed = false;

  constructor(
    private readonly onChanged: () => void,
    private readonly debounceMs = 60,
  ) {}

  /** Schedule a debounced reconciliation check directly (e.g. after saving or applying edits). */
  poke(): void {
    if (this.closed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (!this.closed) this.onChanged();
    }, this.debounceMs);
  }

  /** Sync active directory watchers to the target relative paths of all waiting submissions. */
  async sync(root: string, relativePaths: Iterable<string>): Promise<void> {
    if (this.closed) return;
    const gen = ++this.syncGen;
    const normalizedRoot = path.resolve(root);
    const neededDirs = new Set<string>();

    for (const rel of relativePaths) {
      try {
        const { absolute } = await resolveInRoot(normalizedRoot, rel);
        let dir = path.dirname(absolute);
        while (dir.length >= normalizedRoot.length) {
          const info = await lstat(dir).catch(() => undefined);
          if (info?.isDirectory()) {
            neededDirs.add(dir);
            break;
          }
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      } catch {
        // Invalid paths are rejected earlier by EditSession; skip here.
      }
    }

    if (this.closed || gen !== this.syncGen) return;

    for (const [dir, watcher] of this.watchers) {
      if (!neededDirs.has(dir)) {
        watcher.close();
        this.watchers.delete(dir);
      }
    }

    for (const dir of neededDirs) {
      if (this.watchers.has(dir)) continue;
      try {
        const watcher = watch(dir, (_event, name) => {
          if (name === '.git' || (typeof name === 'string' && (name.startsWith('.git/') || name.startsWith('.git\\')))) {
            return;
          }
          this.poke();
        });
        watcher.on('error', () => {
          watcher.close();
          if (this.watchers.get(dir) === watcher) this.watchers.delete(dir);
        });
        this.watchers.set(dir, watcher);
      } catch {
        // Fallback: explicit save/apply hooks still trigger poke().
      }
    }
  }

  close(): void {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }
}
