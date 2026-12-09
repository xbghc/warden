import path from 'node:path';
import { access, copyFile, mkdir, mkdtemp, open, rm, utimes, writeFile } from 'node:fs/promises';
import { GitError, LONG_GIT_TIMEOUT_MS, runGit, runGitBuffer, runGitSnapshot, type SnapshotEnv } from './git.js';
import { WardenError } from './errors.js';

/**
 * Where internal snapshots keep their objects: a directory of warden's beside the state file, never the
 * repository. Files the index already has right are not hashed again and their blobs are read from
 * the repository through the alternates, so a snapshot costs about what changed, not the tree.
 */
export function snapshotStore(stateFile: string): string {
  // Keep the existing object directory: preview recovery may still refer to its trees.
  return path.join(path.dirname(stateFile), 'checkpoints');
}

/** The objects directory of the repository `cwd` belongs to; a linked worktree shares the main one's. */
async function repoObjects(cwd: string): Promise<string> {
  const r = await runGit(['rev-parse', '--git-path', 'objects'], { cwd });
  return path.resolve(cwd, r.stdout.trim());
}

/**
 * The objects directory and the index of a checkout, with its object format, from one Git read.
 * `withHead` adds the checked-out commit to the same read; a checkout without one fails as Git does.
 */
async function repoLocations(cwd: string, withHead = false) {
  const r = await runGit(['rev-parse', ...(withHead ? ['HEAD'] : []), '--git-path', 'objects', '--git-path', 'index', '--show-object-format'], { cwd });
  const lines = r.stdout.trim().split('\n');
  const head = withHead ? lines.shift() : undefined;
  const [objects, index, format] = lines;
  if (!objects || !index || (format !== 'sha1' && format !== 'sha256') || (withHead && !/^[0-9a-f]{40,64}$/.test(head ?? '')))
    throw new WardenError(409, 'Unable to identify the Git index location or object format.', 'snapshot_index_invalid');
  return { head, objects: path.resolve(cwd, objects), index: { path: path.resolve(cwd, index), format, hashBytes: format === 'sha256' ? 32 : 20 } };
}

/** Locate only the split-index link; Git itself expands entries and validates the copied indexes.
 * Asking Git for --shared-index-path would already freshen the source shared index's mtime.
 */
function sharedIndex(bytes: Buffer, hashBytes: number): string | undefined {
  const invalid = () => new WardenError(409, 'Invalid Git index format. Unable to create a snapshot.', 'snapshot_index_invalid');
  const end = bytes.length - hashBytes;
  if (end < 12 || bytes.toString('ascii', 0, 4) !== 'DIRC') throw invalid();
  const version = bytes.readUInt32BE(4);
  if (version < 2 || version > 4) throw invalid();
  const count = bytes.readUInt32BE(8);
  let offset = 12;
  for (let entry = 0; entry < count; entry++) {
    const start = offset;
    const flagsAt = start + 40 + hashBytes;
    if (flagsAt + 2 > end) throw invalid();
    const extended = (bytes.readUInt16BE(flagsAt) & 0x4000) !== 0;
    offset = flagsAt + 2 + (extended ? 2 : 0);
    if (version === 4) {
      // Version 4 replaces eight-byte entry padding with a prefix-length varint.
      do {
        if (offset >= end) throw invalid();
      } while (bytes[offset++]! & 0x80);
    }
    const terminator = bytes.indexOf(0, offset);
    if (terminator < 0 || terminator >= end) throw invalid();
    offset = version === 4 ? terminator + 1 : start + Math.ceil((terminator + 1 - start) / 8) * 8;
  }
  while (offset < end) {
    if (offset + 8 > end) throw invalid();
    const size = bytes.readUInt32BE(offset + 4);
    if (offset + 8 + size > end) throw invalid();
    if (bytes.toString('ascii', offset, offset + 4) === 'link') {
      if (size < hashBytes) throw invalid();
      const hash = bytes.subarray(offset + 8, offset + 8 + hashBytes);
      return hash.some((byte) => byte !== 0) ? hash.toString('hex') : undefined;
    }
    offset += 8 + size;
  }
  if (offset !== end) throw invalid();
  return undefined;
}

/** Object access alone, for reading a snapshot's files: no index is involved. */
export async function snapshotObjects(cwd: string, store: string): Promise<SnapshotEnv> {
  return { objects: path.join(store, 'objects'), alternates: await repoObjects(cwd) };
}

/**
 * Runs `fn` against a throwaway copy of the worktree's index. Starting from the real index rather
 * than an empty one is what keeps this cheap: git trusts its stat data and hashes only the files
 * that changed, which is also why the copy is dated a second before the original. A copy dated now
 * would pass off entries git was still unsure of (a file written in the same second as the index)
 * as clean; dated earlier, git looks at their content instead.
 */
async function withIndexCopy<T>(cwd: string, store: string, fn: (env: Required<SnapshotEnv>, head?: string) => Promise<T>, withHead = false): Promise<T> {
  const tmp = path.join(store, 'tmp');
  await mkdir(path.join(store, 'objects'), { recursive: true });
  await mkdir(tmp, { recursive: true });
  const located = await repoLocations(cwd, withHead);
  const objects: SnapshotEnv = { objects: path.join(store, 'objects'), alternates: located.objects };
  const index = located.index;
  const directory = await mkdtemp(path.join(tmp, 'index-'));
  const copy = path.join(directory, 'index');
  try {
    const source = await open(index.path, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    // No index yet (nothing ever added): git starts an empty one where it is told to.
    if (source) {
      let earlier: number;
      let bytes: Buffer;
      try {
        earlier = Math.floor((await source.stat()).mtimeMs / 1000) - 1;
        bytes = await source.readFile();
      } finally {
        await source.close();
      }
      await writeFile(copy, bytes, { flag: 'wx', mode: 0o600 });
      const shared = sharedIndex(bytes, index.hashBytes);
      if (shared) {
        // Even reading a split index touches its shared file. Give Git private metadata
        // and a copied shared index while flattening, then reuse the source configuration
        // for actual content capture with a standalone temporary index.
        await copyFile(path.join(path.dirname(index.path), `sharedindex.${shared}`), path.join(directory, `sharedindex.${shared}`));
        await mkdir(path.join(directory, 'refs'));
        await mkdir(path.join(directory, 'objects'));
        await writeFile(path.join(directory, 'HEAD'), 'ref: refs/heads/snapshot\n');
        await writeFile(
          path.join(directory, 'config'),
          `[core]\nrepositoryformatversion = ${index.format === 'sha256' ? '1' : '0'}\nbare = false\n` +
            (index.format === 'sha256' ? '[extensions]\nobjectFormat = sha256\n' : ''),
        );
        await runGitSnapshot(['update-index', '--no-split-index'], { cwd, ...objects, index: copy, gitDirectory: directory });
      }
      await utimes(copy, earlier, earlier);
    }
    return await fn({ ...objects, index: copy }, located.head);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Git's automatic CRLF handling needs the indexed blob, even when the working file is unchanged.
 * Copy only blobs Git may rehash (plus indexed attributes), so writes never freshen source objects.
 */
async function seedIndexedBlobs(cwd: string, snapshot: Required<SnapshotEnv>) {
  const listing = await runGit(['ls-files', '--stage', '-z'], { cwd, snapshot });
  const entries = listing.stdout.split('\0').flatMap((record) => {
    const match = /^(100644|100755|120000) ([0-9a-f]{40}(?:[0-9a-f]{24})?) [0-3]\t([\s\S]*)$/.exec(record);
    return match ? [{ oid: match[2]!, file: match[3]! }] : [];
  });
  const copy = async (oid: string) => {
    const destination = path.join(snapshot.objects, oid.slice(0, 2), oid.slice(2));
    const exists = await access(destination).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      },
    );
    if (exists) return;
    const blob = await runGitBuffer(['show', oid, '--'], { cwd, snapshot });
    const file = path.join(path.dirname(snapshot.index), 'blob');
    await writeFile(file, blob.stdout, { mode: 0o600 });
    const stored = await runGitSnapshot(['hash-object', '-w', '--no-filters', '--', file], { cwd, ...snapshot });
    if (stored.stdout.trim() !== oid) throw new WardenError(409, 'Git index object mismatch. Unable to create a snapshot.', 'snapshot_object_invalid');
  };
  // Missing working-tree attributes still apply through the index, including in sparse checkouts.
  for (const entry of entries) if (entry.file === '.gitattributes' || entry.file.endsWith('/.gitattributes')) await copy(entry.oid);
  const modified = new Set((await runGitSnapshot(['ls-files', '--modified', '-z'], { cwd, ...snapshot })).stdout.split('\0'));
  for (const entry of entries) if (modified.has(entry.file)) await copy(entry.oid);
}

/** Writes the working tree of `cwd` into the store as a tree, tracked and untracked files alike; returns its sha. */
export async function snapshotWorktree(cwd: string, store: string): Promise<string> {
  return (await snapshot(cwd, store, false)).tree;
}

/**
 * The same snapshot with the commit checked out when it began, from the read that locates the
 * index. A caller that needs both, every second for each connected workspace, saves a Git process.
 */
export async function snapshotCheckout(cwd: string, store: string): Promise<{ head: string; tree: string }> {
  const taken = await snapshot(cwd, store, true);
  return { head: taken.head!, tree: taken.tree };
}

async function snapshot(cwd: string, store: string, withHead: boolean): Promise<{ head?: string; tree: string }> {
  return withIndexCopy(
    cwd,
    store,
    async (snapshot, head) => {
      await seedIndexedBlobs(cwd, snapshot);
      // Hashing every new or changed file scales with the workspace, not with Git's startup cost.
      await runGitSnapshot(['add', '--all'], { cwd, ...snapshot, timeoutMs: LONG_GIT_TIMEOUT_MS }).catch((error: unknown) => {
        // Git records a nested repository by its commit and refuses one that has none. Its own
        // message names the folder but not what to do, and this stops every review and connection.
        const nested = error instanceof GitError ? /^(?:error|fatal): '(.+?)\/?' does not have a commit checked out$/m.exec(error.stderr)?.[1] : undefined;
        if (!nested) throw error;
        throw new WardenError(
          409,
          // The whole path, because the same snapshot serves every task workspace and the work folder.
          `${path.join(cwd, nested)} is a Git repository without commits, which Git cannot record. Remove its .git folder to include its files, then try again.`,
          'nested_repository_empty',
        );
      });
      const r = await runGitSnapshot(['write-tree', '--missing-ok'], { cwd, ...snapshot });
      return { head, tree: r.stdout.trim() };
    },
    withHead,
  );
}
