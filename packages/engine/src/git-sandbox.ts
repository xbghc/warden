import path from 'node:path';
import { lstat, mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { DIFF_OUTPUT_ARGS, GitError, LONG_GIT_TIMEOUT_MS, listGitWorktrees, runGit, runGitBuffer, runGitWrite, type SnapshotEnv } from './git.js';
import type { StateStore } from './state.js';
import type { DevelopmentChange } from '@warden/shared';
import { importSharedCommit, isSharedCheckout, sharedRepositoryPath, validatedSharedRepository } from './shared-repository.js';

export const gitOid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value);
export const gitMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
export async function oid(cwd: string, ref: string) {
  return (await runGit(['rev-parse', '--verify', ref], { cwd })).stdout.trim();
}
/**
 * A manual rebase/merge may already have incorporated the new primary baseline. Tasks started from
 * the same commit ask primary the same questions; a caller that resolves several in one request
 * passes `primaryReads` so each is asked once.
 */
export async function deliveryBase(change: DevelopmentChange, head: string, target: string, primary: string, primaryReads?: Map<string, Promise<unknown>>) {
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    if (!primaryReads) return read();
    let pending = primaryReads.get(key) as Promise<T> | undefined;
    if (!pending) {
      pending = read();
      primaryReads.set(key, pending);
    }
    return pending;
  };
  const cwd = change.worktree;
  // A workspace without a commit of its own sits on the base commit, which is the usual state under
  // the preview's one-second refresh: a commit is its own ancestor, and that needs no Git process.
  if (target === head) return target;
  const contains = await runGit(['merge-base', '--is-ancestor', target, head], { cwd, okCodes: [0, 1, 128] });
  if (contains.code === 0) return target;
  const stored = change.sourceBase ?? change.base;
  // A manual rebase or merge can incorporate primary commits newer than the stored boundary before
  // primary moves on again, for example by reverting one of them. The newest primary commit in the
  // task is then the boundary, so those commits are never delivered, replayed or previewed as task
  // changes. The task clone may lack newer primary commits, so each side lists its own history. A
  // delivered source tip is not on primary, so it lists nothing there and keeps precedence.
  const since = async (repository: string, tip: string, exclude = stored) => {
    const result = await runGit(['rev-list', '--topo-order', tip, '--not', exclude, '--'], { cwd: repository, okCodes: [0, 128] });
    return result.code === 0 ? result.stdout.split('\n').filter(Boolean) : [];
  };
  // A delivered source tip exists only in the task. Primary's history since that delivery starts
  // at the commit the delivery created; without it, a sync made after a committed delivery would
  // be forgotten as soon as primary moved again.
  const known = await once(`known ${stored}`, () => runGit(['rev-parse', '--verify', '--quiet', `${stored}^{commit}`], { cwd: primary, okCodes: [0, 1, 128] }));
  const exclude = known.code === 0 ? stored : (change.deliveries?.at(-1)?.commit ?? stored);
  const onPrimary = await once(`since ${target} ${exclude}`, () => since(primary, target, exclude));
  if (!onPrimary.length) return stored;
  const inTask = new Set(await since(cwd, head));
  return onPrimary.find((commit) => inTask.has(commit)) ?? stored;
}

/** Saved delivery content belongs only to its recorded source boundary. A manual
 * rebase or merge that advances that boundary also supersedes the saved tree.
 */
export function deliveryContentBase(change: DevelopmentChange, boundary: string, delivered: string | undefined): string {
  return boundary === (change.sourceBase ?? change.base) ? (delivered ?? boundary) : boundary;
}

/** Saved content counts as delivered only while its delivery commit is still on the base branch.
 * After that commit is reset away, the same content is undelivered again.
 */
export async function deliveredTree(change: DevelopmentChange, target: string, primary: string): Promise<string | undefined> {
  const commit = change.deliveries?.at(-1)?.commit;
  if (!change.sourceTree || !commit) return change.sourceTree;
  const kept = await runGit(['merge-base', '--is-ancestor', commit, target], { cwd: primary, okCodes: [0, 1, 128] });
  return kept.code === 0 ? change.sourceTree : undefined;
}

/** Patches stay bytes end to end: `--binary` only armours files containing NUL, so text in a
 * legacy encoding appears raw and a UTF-8 round trip would replace it with U+FFFD.
 */
export async function patchBetween(cwd: string, from: string, to: string, snapshot?: SnapshotEnv, paths?: string[]): Promise<Buffer> {
  const args = ['diff', ...DIFF_OUTPUT_ARGS, '--binary', '--full-index', '--no-renames', from, to, '--'];
  if (!paths) return (await runGitBuffer(args, { cwd, snapshot })).stdout;
  // Per-file patches concatenate into one; batches keep a long list within the command line limit.
  // A selected path also selects everything beneath it, so no path may lie beneath another.
  const parts: Buffer[] = [];
  for (let offset = 0; offset < paths.length; offset += 100)
    parts.push((await runGitBuffer([...args, ...paths.slice(offset, offset + 100).map((file) => `:(literal)${file}`)], { cwd, snapshot })).stdout);
  return Buffer.concat(parts);
}

const REFUSED_FILE =
  /^error: (.+): (?:does not exist in index|already exists in index|does not match index|patch does not apply|already exists in working directory|No such file or directory|wrong type)$/;
const CONFLICTING_FILE = /^Applied patch to '(.+)' with conflicts\.$/;
// Printed on the way to a result, not as one: a mode-only change has no blob to merge and is applied
// directly, and a failed hunk is reported again with its file.
const NOT_A_RESULT = /^error: (?:repository lacks the necessary blob to perform 3-way merge\.|patch failed: .+)$/;

/**
 * What `git apply --3way` said when it refused a patch as a whole, which applies nothing and so
 * leaves no file unmerged: the files it refused or found conflicting, and a message for when it
 * names none. Git prints progress such as "Applied patch to 'a.ts' cleanly." first, so its first
 * line is not the reason. Any error this does not recognise empties the list in favour of that
 * error. The list is what Git named before it stopped: it checks every file before writing any, so
 * a file that would only fail when written is not among them and is reported on the next attempt.
 * A command that timed out or could not start said nothing reliable and names no file.
 */
export function refusedPatch(error: unknown): { files: string[]; message: string } {
  const lines =
    error instanceof GitError && error.code === 'git_failed'
      ? error.stderr
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
  const files = new Set<string>();
  let other: string | undefined;
  for (const line of lines) {
    const file = REFUSED_FILE.exec(line)?.[1] ?? CONFLICTING_FILE.exec(line)?.[1];
    if (file) files.add(file);
    else if (/^(?:error|fatal): /.test(line) && !NOT_A_RESULT.test(line)) other ??= line.replace(/^(?:error|fatal): /, '');
  }
  return { files: other ? [] : [...files], message: other ?? gitMessage(error) };
}

/** Server-generated patches only. No shell, no partial/reject application, no automatic stash. */
export async function applyPatch(
  cwd: string,
  patch: Buffer,
  index: boolean,
  threeWay = false,
  write: (args: string[]) => Promise<unknown> = (args) => runGitWrite(args, { cwd }),
  reverse = false,
) {
  if (!patch.length) return;
  const tmp = await mkdtemp(path.join((await import('node:os')).tmpdir(), 'warden-patch-'));
  try {
    const file = path.join(tmp, 'change.patch');
    await writeFile(file, patch, { mode: 0o600 });
    const flags = ['--whitespace=nowarn', ...(index ? ['--index'] : []), ...(threeWay ? ['--3way'] : []), ...(reverse ? ['-R'] : [])];
    // Preview intentionally leaves index stat data untouched. Once staging is explicitly
    // requested, refresh it so restored-but-identical files satisfy apply --index's check.
    if (index) await write(['update-index', '--refresh']);
    if (!threeWay) await write(['apply', '--check', ...flags, file]);
    await write(['apply', ...flags, file]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Detached worktrees share objects, but trial replay owns its files, index and HEAD. */
export class GitSandbox {
  private constructor(
    readonly path: string,
    private readonly store: StateStore,
    private readonly identity: string[] = [],
  ) {}

  static async create(store: StateStore, source: string, head: string) {
    const root = path.join(path.dirname(store.file), 'operations');
    await mkdir(root, { recursive: true });
    const repository = await importSharedCommit(store.repoRoot, source, head);
    const identity: string[] = [];
    for (const [field, fallback] of [
      ['user.name', 'Warden'],
      ['user.email', 'warden@localhost'],
    ]) {
      const configured = await runGit(['config', '--get', field!], { cwd: source, okCodes: [0, 1] });
      identity.push('-c', `${field}=${configured.stdout.trim() || fallback}`);
    }
    const sandbox = new GitSandbox(await mkdtemp(path.join(root, 'git-')), store, identity);
    try {
      // Checking out a whole tree, like writing a new clone, can exceed the default on large repositories.
      await runGitWrite([...sandbox.options(), 'worktree', 'add', '--quiet', '--detach', '--', sandbox.path, head], {
        cwd: repository,
        timeoutMs: LONG_GIT_TIMEOUT_MS,
      });
      return sandbox;
    } catch (error) {
      await sandbox.dispose();
      throw error;
    }
  }
  static open(store: StateStore, location: string) {
    const root = path.join(path.dirname(store.file), 'operations');
    if (path.dirname(location) !== root || !path.basename(location).startsWith('git-')) throw new Error('Invalid operation directory');
    return new GitSandbox(location, store);
  }

  private options() {
    // This path is beneath the worktree's .git file, so it cannot contain hooks. Never
    // persist these overrides: task commits use the same repository configuration.
    return [
      '-c',
      `core.hooksPath=${path.join(this.path, '.git', 'disabled-hooks')}`,
      '-c',
      'commit.gpgSign=false',
      '-c',
      'tag.gpgSign=false',
      '-c',
      'rebase.updateRefs=false',
      ...this.identity,
    ];
  }

  private async registered(repository: string) {
    const listed = await listGitWorktrees(repository, true);
    const wanted = await realpath(this.path).catch(() => path.resolve(this.path));
    for (const field of listed.split('\0')) {
      if (!field.startsWith('worktree ')) continue;
      const location = field.slice('worktree '.length);
      if ((await realpath(location).catch(() => path.resolve(location))) === wanted) return true;
    }
    return false;
  }

  /** Old journals can still name standalone repositories, but never arbitrary linked worktrees. */
  private async repository() {
    const directory = await lstat(this.path);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Invalid operation directory');
    const parent = await realpath(path.dirname(this.path));
    if ((await realpath(this.path)) !== path.join(parent, path.basename(this.path))) throw new Error('Invalid operation directory');
    const git = await lstat(path.join(this.path, '.git'));
    if (git.isDirectory() && !git.isSymbolicLink()) {
      const result = await runGit(['rev-parse', '--show-toplevel', '--git-common-dir'], { cwd: this.path });
      const [top, common] = result.stdout.trim().split('\n');
      if (
        top &&
        common &&
        (await realpath(top)) === (await realpath(this.path)) &&
        (await realpath(path.resolve(this.path, common))) === path.join(await realpath(this.path), '.git')
      )
        return undefined;
      throw new Error('Invalid operation worktree');
    }
    if (!git.isFile() || !(await isSharedCheckout(this.store.repoRoot, this.path))) throw new Error('Invalid operation repository');
    return sharedRepositoryPath(await realpath(this.store.repoRoot));
  }

  async write(args: string[]) {
    await this.repository();
    // Apply, commit and trial rebases rewrite the sandbox's whole working tree.
    return runGitWrite([...this.options(), ...args], { cwd: this.path, timeoutMs: LONG_GIT_TIMEOUT_MS });
  }

  async validate() {
    await this.repository();
  }

  async apply(patch: Buffer, index: boolean, threeWay = false, source?: { cwd: string; snapshot: SnapshotEnv }) {
    await this.repository();
    // A delivered uncommitted blob may exist only in checkpoints after Git prunes trial
    // commits. Three-way application needs that exact base even if primary hooks changed it.
    if (threeWay && source) {
      // Header lines are ASCII; latin1 maps every other byte to one character without loss.
      const bases = new Set(
        [...patch.toString('latin1').matchAll(/^index ([a-f0-9]{40}(?:[a-f0-9]{24})?)\.\.[a-f0-9]+(?: (?:100644|100755|120000))?$/gm)].map(
          (match) => match[1]!,
        ),
      );
      for (const base of bases) {
        if (/^0+$/.test(base)) continue;
        const present = await runGit(['rev-parse', '--verify', '--quiet', `${base}^{blob}`], { cwd: this.path, okCodes: [0, 1, 128] });
        if (present.code === 0) continue;
        const blob = await runGitBuffer(['show', base, '--'], source);
        const directory = await mkdtemp(path.join((await import('node:os')).tmpdir(), 'warden-base-'));
        try {
          const file = path.join(directory, 'blob');
          await writeFile(file, blob.stdout, { mode: 0o600 });
          const stored = await this.write(['hash-object', '-w', '--no-filters', '--', file]);
          if (stored.stdout.trim() !== base) throw new Error('The saved patch base could not be restored.');
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
    // Applying also writes the index, so it needs the same hook isolation as trial commits.
    await applyPatch(this.path, patch, index, threeWay, (args) => this.write(args));
  }

  async fetch(source: string, head: string) {
    if (!gitOid(head)) throw new Error('Invalid operation commit');
    await this.repository();
    const exists = await runGit(['rev-parse', '--verify', '--quiet', `${head}^{commit}`], { cwd: this.path, okCodes: [0, 1, 128] });
    if (exists.code === 0) return;
    const expected = await runGit(['rev-parse', '--verify', `${head}^{commit}`], { cwd: source });
    if (expected.stdout.trim() !== head) throw new Error('Invalid operation source commit');
    await runGitWrite([...this.options(), 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--', source, head], {
      cwd: this.path,
      timeoutMs: LONG_GIT_TIMEOUT_MS,
    });
  }
  async commit(message = 'Warden temporary composition') {
    await this.write(['commit', '--quiet', '--allow-empty', '-m', message]);
    return oid(this.path, 'HEAD');
  }
  /** The files a failed patch could not be combined in: the ones left unmerged, or else the ones Git named when it refused the patch. */
  async conflicts(error?: unknown) {
    const unmerged = (await runGit(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: this.path })).stdout.split('\0').filter(Boolean);
    return unmerged.length ? unmerged : refusedPatch(error).files;
  }
  async dispose() {
    const directory = await lstat(this.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    // A failed worktree add can leave its allocated empty directory. Nothing else at
    // this path is removed until its repository ownership has been verified.
    if (directory && !(await lstat(path.join(this.path, '.git')).catch(() => undefined))) {
      await rmdir(this.path);
      return;
    }
    const shared = directory ? await this.repository() : await validatedSharedRepository(this.store.repoRoot);
    if (shared) {
      if (directory || (await this.registered(shared)))
        await runGitWrite([...this.options(), 'worktree', 'remove', '--force', '--', this.path], { cwd: shared });
    } else if (directory) await rm(this.path, { recursive: true });
  }
}
