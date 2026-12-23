import { watch, type FSWatcher } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { isPlanPath, type EditList } from '@warden/shared';
import { previewEdits, type EditPreview, type PreviewEditsOptions } from './preview.js';
import { resolveInRoot } from './session.js';

export function previewSignature(preview: EditPreview): string {
  return preview.files.map((file) => `${file.path}\0${file.original ?? ''}\0${file.proposed ?? ''}`).join('\x1e');
}

function failureFingerprint(preview: EditPreview): string {
  const filesPart = preview.files.map((file) => `${file.path}:${file.original?.length ?? -1}`).join('|');
  const failsPart = preview.failures.map((item) => `${item.id}:${item.reason}`).join('|');
  return `${filesPart}#${failsPart}`;
}

/**
 * Preview an edit list during background disk-watcher reconciliation. In-place saves (`O_TRUNC`
 * followed by `write`) briefly expose an empty or partial file to concurrent readers; when a
 * background check observes unmatched edits, wait for the failure state on disk to settle across
 * consecutive reads so non-conflicting saves never trigger a false conflict re-proposal.
 */
export async function previewEditsSettled(root: string, list: EditList, settleMs = 60, options?: PreviewEditsOptions): Promise<EditPreview> {
  let current = await previewEdits(root, list, options);
  if (current.failures.length === 0 || settleMs <= 0) return current;
  let stableCount = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const next = await previewEdits(root, list, options);
    if (next.failures.length === 0) return next;
    if (failureFingerprint(next) === failureFingerprint(current)) {
      stableCount += 1;
      if (stableCount >= 2) return next;
    } else {
      stableCount = 0;
    }
    current = next;
  }
  return current;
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
  async sync(root: string, relativePaths: Iterable<string>, options?: { planFiles?: Iterable<string> }): Promise<void> {
    if (this.closed) return;
    const gen = ++this.syncGen;
    const normalizedRoot = path.resolve(root);
    const neededDirs = new Set<string>();

    const addNearestExistingDir = async (absoluteTarget: string, minRoot?: string) => {
      let dir = path.dirname(path.resolve(absoluteTarget));
      while (!minRoot || dir.length >= minRoot.length) {
        const info = await lstat(dir).catch(() => undefined);
        if (info?.isDirectory()) {
          neededDirs.add(dir);
          break;
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    };

    for (const rel of relativePaths) {
      if (isPlanPath(rel)) continue;
      try {
        const { absolute } = await resolveInRoot(normalizedRoot, rel);
        await addNearestExistingDir(absolute, normalizedRoot);
      } catch {
        // Invalid paths are rejected earlier by EditSession; skip here.
      }
    }

    if (options?.planFiles) {
      for (const planFile of options.planFiles) {
        await addNearestExistingDir(planFile);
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
