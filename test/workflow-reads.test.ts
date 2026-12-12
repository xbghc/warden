import os from 'node:os';
import path from 'node:path';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DevelopmentChange } from '@warden/shared';
import { resolveRepo, StateStore, WorkflowService } from './compat/index.js';
import { GitSandbox } from '../packages/engine/src/git-sandbox.js';
import { PreviewService } from '../packages/engine/src/preview.js';
import * as git from '../packages/engine/src/git.js';
import * as worktrees from '../packages/engine/src/worktrees.js';
import { listCheckoutIdentities } from '../packages/engine/src/worktrees.js';
import { makeFixtureRepo, type FixtureRepo } from './fixtures/make-repo.js';

let fx: FixtureRepo;
let data: string;
let store: StateStore;
let workflow: WorkflowService;
let checkouts: string[];
const longGitTimeout = process.platform === 'win32' ? 90_000 : 30_000;

beforeEach(async () => {
  fx = await makeFixtureRepo('warden-workflow-reads-');
  fx.git('switch', '-qc', 'feature/order');
  data = await mkdtemp(path.join(os.tmpdir(), 'warden-workflow-reads-data-'));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(data, 'config'));
  // Git for Windows ships a system attributes file independently of its system config.
  // Cache fixtures explicitly exclude it while still testing changes to global attributes.
  vi.stubEnv('GIT_ATTR_NOSYSTEM', '1');
  store = new StateStore(path.join(data, 'state.json'), fx.root);
  workflow = new WorkflowService(await resolveRepo(fx.root), store);
  checkouts = [];
  await workflow.configure('feature/order');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(checkouts.map((checkout) => rm(checkout, { recursive: true, force: true })));
  await fx.cleanup();
  await rm(data, { recursive: true, force: true });
});

async function task(kind: 'clone' | 'worktree' | 'shared' = 'worktree') {
  const change = await workflow.start((await workflow.create({ title: 'Read checks' })).id, { kind });
  checkouts.push(change.worktree);
  return change;
}

async function commit(cwd: string, file: string, content: string) {
  await writeFile(path.join(cwd, file), content);
  fx.git('-C', cwd, 'add', '--', file);
  fx.git('-C', cwd, 'commit', '-qm', `Change ${file}`);
}

async function behind(kind: 'clone' | 'worktree' | 'shared' = 'worktree', conflict = false) {
  const change = await task(kind);
  await commit(change.worktree, conflict ? 'src/b.ts' : 'task.txt', 'Task change\n');
  await commit(fx.root, conflict ? 'src/b.ts' : 'primary.txt', 'Primary change\n');
  return change;
}

const check = async (change: DevelopmentChange) => (await workflow.rebaseChecks()).checks.find((row) => row.changeId === change.id)!;

describe('shared workflow reads', () => {
  it('asks primary once for the history that tasks started from the same commit share', { timeout: longGitTimeout }, async () => {
    const tasks = [await task('clone'), await task('clone'), await task('clone')];
    for (const [index, change] of tasks.entries()) {
      fx.git('-C', change.worktree, 'config', 'user.name', 'Fixture');
      fx.git('-C', change.worktree, 'config', 'user.email', 'fixture@example.com');
      await commit(change.worktree, `task-${index}.txt`, 'Task change\n');
    }
    await commit(fx.root, 'primary.txt', 'Primary change\n');
    const target = fx.git('rev-parse', 'HEAD').trim();
    const reads = vi.spyOn(git, 'runGit');
    const response = await workflow.get();
    const inPrimary = reads.mock.calls.filter(([, options]) => options.cwd === fx.root).map(([args]) => args.slice(0, 2).join(' '));
    reads.mockRestore();
    expect(inPrimary.filter((command) => command === 'rev-list --topo-order')).toHaveLength(1);
    expect(inPrimary.filter((command) => command === 'rev-parse --verify')).toHaveLength(2);
    // Each task is still resolved on its own: none has taken up the new primary commit.
    expect(response.developmentHead).toBe(target);
    for (const change of tasks) expect(response.workflow!.changes.find((row) => row.id === change.id)!.base).not.toBe(target);
  });

  it('takes each task HEAD from the checkout listing and follows it when the workspace moves', { timeout: longGitTimeout }, async () => {
    const tasks = [await task('worktree'), await task('clone'), await task('shared')];
    for (const [index, change] of tasks.entries()) {
      fx.git('-C', change.worktree, 'config', 'user.name', 'Fixture');
      fx.git('-C', change.worktree, 'config', 'user.email', 'fixture@example.com');
      await commit(change.worktree, `task-${index}.txt`, 'Task change\n');
    }
    const started = fx.git('rev-parse', 'HEAD').trim();
    const reads = [vi.spyOn(git, 'runGit'), vi.spyOn(git, 'runGitBuffer'), vi.spyOn(git, 'runGitSnapshot')];
    const first = await workflow.get();
    const inTasks = reads.flatMap((read) => read.mock.calls).filter(([, options]) => tasks.some((change) => change.worktree === options.cwd));
    for (const read of reads) read.mockRestore();
    // The listing already resolved every HEAD, so each task only needs its ancestry check.
    expect(inTasks.filter(([args]) => args.includes('HEAD') && args.includes('--verify'))).toEqual([]);
    expect(inTasks.filter(([args]) => args[0] === 'merge-base')).toHaveLength(3);
    for (const change of tasks) expect(first.workflow!.changes.find((row) => row.id === change.id)!.base).toBe(started);

    // A later read lists again, so a workspace that took up a new primary commit moves its boundary.
    await commit(fx.root, 'primary.txt', 'Primary change\n');
    const target = fx.git('rev-parse', 'HEAD').trim();
    for (const change of tasks.slice(0, 2)) {
      fx.git('-C', change.worktree, 'fetch', '-q', fx.root, target);
      fx.git('-C', change.worktree, 'merge', '-q', '--no-edit', target);
    }
    const second = await workflow.get();
    expect(second.error).toBeUndefined();
    expect(tasks.map((change) => second.workflow!.changes.find((row) => row.id === change.id)!.base)).toEqual([target, target, started]);
  });

  it.each(['worktree', 'shared'] as const)('runs no history read for a %s task whose branch lost its commits', { timeout: longGitTimeout }, async (kind) => {
    const change = await task(kind);
    const base = (await workflow.get()).workflow!.changes.find((row) => row.id === change.id)!.base;
    fx.git('-C', change.worktree, 'update-ref', '-d', `refs/heads/${change.branch}`);
    const reads = vi.spyOn(git, 'runGit');
    const response = await workflow.get();
    expect(reads.mock.calls.filter(([args]) => args[0] === 'merge-base' || args[0] === 'rev-list')).toEqual([]);
    reads.mockRestore();
    expect(response.error).toBeUndefined();
    expect(response.workflow!.changes.find((row) => row.id === change.id)!.base).toBe(base);
  });

  it('reads only the reviewed workspace status when reviewing a task', { timeout: longGitTimeout }, async () => {
    const [reviewed, second] = [await task('worktree'), await task('clone'), await task('shared')] as const;
    fx.git('-C', reviewed.worktree, 'config', 'user.name', 'Fixture');
    fx.git('-C', reviewed.worktree, 'config', 'user.email', 'fixture@example.com');
    await commit(reviewed.worktree, 'reviewed.txt', 'Task change\n');
    await writeFile(path.join(second.worktree, 'other.txt'), 'Unsaved elsewhere\n');
    await writeFile(path.join(fx.root, 'primary.txt'), 'Unsaved in primary\n');
    const statuses = async (id: string) => {
      const reads = vi.spyOn(git, 'runGitBuffer');
      const review = await workflow.review(id);
      const read = reads.mock.calls.filter(([args]) => args[0] === 'status').map(([, options]) => options.cwd);
      reads.mockRestore();
      return { review, read };
    };
    // A committed, clean workspace is reviewed as a range; no other checkout decides anything about it.
    const clean = await statuses(reviewed.id);
    expect(clean.read).toEqual([reviewed.worktree]);
    expect(clean.review).toMatchObject({ changeId: reviewed.id, sourceHead: fx.git('-C', reviewed.worktree, 'rev-parse', 'HEAD').trim() });
    expect(clean.review!.sourceTree).toBeUndefined();

    // Unsaved files are reviewed as a snapshot, guarded by a second status read of the same workspace.
    await writeFile(path.join(reviewed.worktree, 'reviewed.txt'), 'Unsaved task change\n');
    const dirty = await statuses(reviewed.id);
    expect(new Set(dirty.read)).toEqual(new Set([reviewed.worktree]));
    expect(dirty.review!.sourceTree).toMatch(/^[0-9a-f]{40,64}$/);
    expect(dirty.review!.targetKey).toContain('snapshot');

    const other = await statuses(second.id);
    expect(new Set(other.read)).toEqual(new Set([second.worktree]));
    expect(other.review!.sourceTree).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it('refuses a review when the workspace commits between the listing and its status read', { timeout: longGitTimeout }, async () => {
    for (const kind of ['worktree', 'clone', 'shared'] as const) {
      const change = await task(kind);
      fx.git('-C', change.worktree, 'config', 'user.name', 'Fixture');
      fx.git('-C', change.worktree, 'config', 'user.email', 'fixture@example.com');
      await writeFile(path.join(change.worktree, 'agent.txt'), 'Agent work\n');
      const get = workflow.get.bind(workflow);
      const racing = vi.spyOn(workflow, 'get').mockImplementation(async (inventory) => {
        await inventory;
        await commit(change.worktree, 'agent.txt', 'Agent work\n');
        return get(inventory);
      });
      await expect(workflow.review(change.id)).rejects.toMatchObject({ code: 'review_changed' });
      racing.mockRestore();
      // The next read lists the new HEAD and reviews the commit.
      expect(await workflow.review(change.id)).toMatchObject({ sourceHead: fx.git('-C', change.worktree, 'rev-parse', 'HEAD').trim() });
    }
  });

  it('refuses a review when the workspace switches branches between the listing and its status read', { timeout: longGitTimeout }, async () => {
    for (const kind of ['worktree', 'clone', 'shared'] as const) {
      const change = await task(kind);
      const get = workflow.get.bind(workflow);
      const racing = vi.spyOn(workflow, 'get').mockImplementation(async (inventory) => {
        await inventory;
        fx.git('-C', change.worktree, 'switch', '-qc', `elsewhere-${kind}`);
        return get(inventory);
      });
      await expect(workflow.review(change.id)).rejects.toMatchObject({ code: 'review_changed' });
      racing.mockRestore();
      // Listed on another branch, the workspace is reviewed from its base without a HEAD.
      const moved = await workflow.review(change.id);
      expect(moved!.sourceHead).toBeUndefined();
      expect(moved!.targetKey).toContain(':base:');
    }
  });

  it('reviews a workspace whose HEAD names a ref outside refs/heads from its base', { timeout: longGitTimeout }, async () => {
    for (const kind of ['worktree', 'clone', 'shared'] as const) {
      const change = await task(kind);
      fx.git('-C', change.worktree, 'tag', `mark-${kind}`);
      fx.git('-C', change.worktree, 'symbolic-ref', 'HEAD', `refs/tags/mark-${kind}`);
      const review = await workflow.review(change.id);
      expect(review!.sourceHead).toBeUndefined();
      expect(review!.targetKey).toContain(':base:');
    }
  });

  it('reviews an unborn task branch and a replaced workspace directory without refusing', { timeout: longGitTimeout }, async () => {
    for (const kind of ['worktree', 'shared'] as const) {
      // Git lists an unborn HEAD as zeros and status reports none; the two reads still agree.
      const unborn = await task(kind);
      fx.git('-C', unborn.worktree, 'update-ref', '-d', `refs/heads/${unborn.branch}`);
      fx.git('-C', unborn.worktree, 'read-tree', '--empty');
      fx.git('-C', unborn.worktree, 'clean', '-fdxq');
      await expect(workflow.review(unborn.id)).resolves.toMatchObject({ changeId: unborn.id });

      // Another repository on a branch of the same name is not compared with the listing.
      const replaced = await task(kind);
      await rm(replaced.worktree, { recursive: true, force: true });
      await mkdir(replaced.worktree);
      fx.git('-C', replaced.worktree, 'init', '-q', '-b', replaced.branch);
      const review = await workflow.review(replaced.id);
      expect(review!.sourceHead).toBeUndefined();
      expect(review!.targetKey).toContain(':base:');
    }
  });

  it('names a base branch that was renamed or deleted in primary', { timeout: longGitTimeout }, async () => {
    const change = await task('worktree');
    fx.git('switch', '-q', 'main');
    fx.git('branch', '-qm', 'feature/order', 'feature/renamed');
    const missing = 'The base branch feature/order no longer exists. Restore it in the primary folder.';
    expect((await workflow.get()).error).toBe(missing);
    await expect(workflow.rebaseChecks()).rejects.toMatchObject({ status: 409, code: 'development_branch_missing', message: missing });
    // Restoring the branch is enough; nothing was recorded about its absence.
    fx.git('branch', '-qm', 'feature/renamed', 'feature/order');
    expect((await workflow.get()).error).toBeUndefined();
    expect((await workflow.rebaseChecks()).checks.map((row) => row.changeId)).toEqual([change.id]);
  });

  it('keeps unsupported attribute lookups uncached even when system attributes are disabled', { timeout: longGitTimeout }, async () => {
    const change = await behind();
    const create = vi.spyOn(GitSandbox, 'create');
    const run = git.runGit;
    vi.spyOn(git, 'runGit').mockImplementation((args, options) => {
      if (args[0] === 'var' && args[1] === 'GIT_ATTR_GLOBAL') return Promise.reject(new git.GitError('Unsupported Git variable', 1, ''));
      return run(args, options);
    });
    expect((await check(change)).status).toBe('ready');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('reads one checkout inventory per request for several linked and clone workspaces', { timeout: longGitTimeout }, async () => {
    await task();
    await task();
    await task('clone');
    const list = vi.spyOn(worktrees, 'listWorktreesDetailed');
    const identities = vi.spyOn(worktrees, 'listCheckoutIdentities');
    expect((await workflow.get()).workflow?.changes).toHaveLength(3);
    expect(identities).toHaveBeenCalledTimes(1);
    identities.mockClear();
    expect((await workflow.rebaseChecks()).checks.map((row) => row.status)).toEqual(['current', 'current', 'current']);
    expect(identities).toHaveBeenCalledTimes(1);
    // Neither read needs the status of every checkout.
    expect(list).not.toHaveBeenCalled();
  });

  it('scans each checked workspace once and no other checkout', { timeout: longGitTimeout }, async () => {
    const tasks = [await task(), await task(), await task('clone')];
    // A checkout that no task in this requirement uses, as other worktrees of the repository are.
    const other = path.join(data, 'other');
    fx.git('worktree', 'add', '-q', '--detach', other);
    checkouts.push(other);
    const reads = vi.spyOn(git, 'runGitBuffer');
    expect((await workflow.rebaseChecks()).checks.map((row) => row.status)).toEqual(['current', 'current', 'current']);
    const scanned = reads.mock.calls.filter(([args]) => args[0] === 'status').map(([, options]) => options.cwd);
    reads.mockRestore();
    expect(scanned.sort()).toEqual(tasks.map((row) => row.worktree).sort());
  });

  it('reads no checkout status to keep the work folder current', { timeout: longGitTimeout }, async () => {
    const tasks = [await task(), await task(), await task('clone')];
    const preview = new PreviewService(await resolveRepo(fx.root), store, 0);
    checkouts.push(`${fx.root}-work`);
    expect(await preview.set([tasks[0]!.id])).toMatchObject({ syncStatus: 'synced' });
    const statuses = (reads: { mock: { calls: unknown[][] } }) => reads.mock.calls.filter(([args]) => (args as string[])[0] === 'status').length;
    // An idle tick, as the engine runs every second, then one that publishes a saved edit.
    let reads = vi.spyOn(git, 'runGitBuffer');
    await preview.tick();
    expect(statuses(reads)).toBe(0);
    reads.mockRestore();
    await writeFile(path.join(tasks[0]!.worktree, 'task.txt'), 'Saved edit\n');
    reads = vi.spyOn(git, 'runGitBuffer');
    await preview.tick();
    await preview.tick();
    expect(statuses(reads)).toBe(0);
    reads.mockRestore();
    expect(await preview.get()).toMatchObject({ syncStatus: 'synced' });
    expect(await readFile(path.join(`${fx.root}-work`, 'task.txt'), 'utf8')).toBe('Saved edit\n');
  });

  it("reads primary's own directories once for all the checkouts of a read", { timeout: longGitTimeout }, async () => {
    const tasks = [await task(), await task(), await task()];
    const preview = new PreviewService(await resolveRepo(fx.root), store, 0);
    checkouts.push(`${fx.root}-work`);
    await preview.set([tasks[0]!.id]);
    const inPrimary = (reads: { mock: { calls: unknown[][] } }) =>
      reads.mock.calls.filter(([args, options]) => (args as string[]).includes('--absolute-git-dir') && (options as { cwd: string }).cwd === fx.root).length;
    // Primary, three task workspaces and the work folder are each compared with primary.
    let reads = vi.spyOn(git, 'runGit');
    const response = await workflow.get();
    expect(inPrimary(reads)).toBe(1);
    expect(response.workflow!.changes).toHaveLength(3);
    reads.mockRestore();
    reads = vi.spyOn(git, 'runGit');
    await preview.tick();
    expect(inPrimary(reads)).toBe(1);
    reads.mockRestore();

    // A directory that stopped being this repository's checkout is still told apart.
    await rm(path.join(tasks[1]!.worktree, '.git'));
    fx.git('init', '-q', tasks[1]!.worktree);
    expect((await listCheckoutIdentities(await resolveRepo(fx.root))).find((row) => row.path === tasks[1]!.worktree)).toMatchObject({ foreign: true });
    expect((await listCheckoutIdentities(await resolveRepo(fx.root))).find((row) => row.path === tasks[0]!.worktree)?.foreign).toBeUndefined();
  });

  it('runs no Git process in the workspace of a task that is not connected to keep the work folder current', { timeout: longGitTimeout }, async () => {
    const tasks = [await task('clone'), await task('clone'), await task('clone'), await task('clone')];
    const preview = new PreviewService(await resolveRepo(fx.root), store, 0);
    checkouts.push(`${fx.root}-work`);
    expect(await preview.set([tasks[0]!.id])).toMatchObject({ syncStatus: 'synced' });
    await preview.tick();
    const reads = [vi.spyOn(git, 'runGit'), vi.spyOn(git, 'runGitBuffer'), vi.spyOn(git, 'runGitSnapshot')];
    await preview.tick();
    const visited = new Set(reads.flatMap((spy) => spy.mock.calls.map(([, options]) => (options as { cwd: string }).cwd)));
    for (const spy of reads) spy.mockRestore();
    // Identifying a clone slot takes two Git processes, and this runs every second for every task.
    expect(visited).toContain(tasks[0]!.worktree);
    expect(tasks.slice(1).filter((row) => visited.has(row.worktree))).toEqual([]);

    // A task left out of that inventory is found the moment it is connected, and followed after.
    await writeFile(path.join(tasks[2]!.worktree, 'later.txt'), 'Connected later\n');
    expect(await preview.set([tasks[0]!.id, tasks[2]!.id])).toMatchObject({ syncStatus: 'synced' });
    expect(await readFile(path.join(`${fx.root}-work`, 'later.txt'), 'utf8')).toBe('Connected later\n');
    await writeFile(path.join(tasks[2]!.worktree, 'later.txt'), 'Edited after connecting\n');
    await preview.tick();
    await preview.tick();
    expect(await readFile(path.join(`${fx.root}-work`, 'later.txt'), 'utf8')).toBe('Edited after connecting\n');
    // A connected workspace replaced by another repository is still refused, even one that has a
    // commit on the task's branch: only the clone ownership check tells it apart.
    await rm(path.join(tasks[2]!.worktree, '.git'), { recursive: true });
    fx.git('init', '-q', '-b', tasks[2]!.branch!, tasks[2]!.worktree);
    fx.git('-C', tasks[2]!.worktree, 'commit', '-q', '--allow-empty', '-m', 'Foreign history');
    await preview.tick();
    expect(await preview.get()).toMatchObject({ syncStatus: 'error' });
  });

  it('lists checkouts once and verifies only connected sources to keep the work folder current', { timeout: longGitTimeout }, async () => {
    const tasks = [await task(), await task(), await task('clone')];
    const preview = new PreviewService(await resolveRepo(fx.root), store, 0);
    checkouts.push(`${fx.root}-work`);
    expect(await preview.set([tasks[0]!.id])).toMatchObject({ syncStatus: 'synced' });
    const reads = vi.spyOn(git, 'runGit');
    const listings = vi.spyOn(git, 'listGitWorktrees');
    await preview.tick();
    const calls = reads.mock.calls.map(([args, options]) => ({ args: args.join(' '), cwd: options.cwd }));
    expect(listings.mock.calls.filter(([cwd]) => cwd === fx.root)).toHaveLength(1);
    listings.mockRestore();
    // The ownership read marks a verified checkout: primary and the connected task, not the two
    // unconnected tasks or the work folder. Its answer also locates the unfinished-operation markers.
    expect(calls.filter((call) => call.args.includes('--git-path rebase-merge'))).toEqual([]);
    expect(
      calls
        .filter((call) => call.args === 'rev-parse --show-toplevel --git-common-dir --absolute-git-dir')
        .map((call) => call.cwd)
        .sort(),
    ).toEqual([fx.root, tasks[0]!.worktree].sort());
    reads.mockRestore();

    // An unfinished operation in the connected source still stops its composition.
    const marker = path.resolve(tasks[0]!.worktree, fx.git('-C', tasks[0]!.worktree, 'rev-parse', '--git-path', 'rebase-merge').trim());
    await mkdir(marker, { recursive: true });
    await writeFile(path.join(tasks[0]!.worktree, 'task.txt'), 'Saved edit\n');
    await preview.tick();
    expect(await preview.get()).toMatchObject({ syncStatus: 'error', message: expect.stringContaining('unfinished Git operation') });
  });

  it('reuses a trial while still detecting edits, commits, branch switches and unfinished operations', { timeout: longGitTimeout }, async () => {
    const change = await behind();
    const create = vi.spyOn(GitSandbox, 'create');
    const originalHead = fx.git('-C', change.worktree, 'rev-parse', 'HEAD').trim();
    const indexPath = path.resolve(change.worktree, fx.git('-C', change.worktree, 'rev-parse', '--git-path', 'index').trim());
    const index = await readFile(indexPath);
    expect((await check(change)).status).toBe('ready');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(1);
    expect(await readFile(indexPath)).toEqual(index);
    expect(fx.git('-C', change.worktree, 'rev-parse', 'HEAD').trim()).toBe(originalHead);

    await writeFile(path.join(change.worktree, 'task.txt'), 'Unsaved work\n');
    expect((await check(change)).status).toBe('blocked');
    expect(create).toHaveBeenCalledTimes(1);
    fx.git('-C', change.worktree, 'restore', 'task.txt');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(1);

    await commit(change.worktree, 'task.txt', 'Another source commit\n');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(2);
    await commit(fx.root, 'primary.txt', 'Another primary commit\n');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(3);

    fx.git('-C', change.worktree, 'switch', '-qc', 'different-branch');
    expect(await check(change)).toMatchObject({ status: 'blocked', message: expect.stringContaining('switched branches') });
    fx.git('-C', change.worktree, 'switch', '-q', change.branch);
    const mergeHead = path.resolve(change.worktree, fx.git('-C', change.worktree, 'rev-parse', '--git-path', 'MERGE_HEAD').trim());
    await writeFile(mergeHead, `${originalHead}\n`);
    expect(await check(change)).toMatchObject({ status: 'blocked', message: expect.stringContaining('unfinished merge') });
    await rm(mergeHead);
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('shares concurrent trials and discards transient sandbox failures', { timeout: longGitTimeout }, async () => {
    const change = await behind();
    const create = vi.spyOn(GitSandbox, 'create').mockRejectedValueOnce(new Error('Temporary sandbox failure'));
    expect(await check(change)).toMatchObject({ status: 'blocked', message: 'Temporary sandbox failure' });
    const responses = await Promise.all([check(change), check(change), check(change)]);
    expect(responses.map((row) => row.status)).toEqual(['ready', 'ready', 'ready']);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('rechecks live source files after replay and the target after a cache hit', { timeout: longGitTimeout }, async () => {
    const change = await behind();
    const originalCreate = GitSandbox.create;
    const create = vi.spyOn(GitSandbox, 'create').mockImplementationOnce(async (...args) => {
      const sandbox = await originalCreate(...args);
      const write = sandbox.write.bind(sandbox);
      vi.spyOn(sandbox, 'write').mockImplementation(async (args) => {
        const result = await write(args);
        if (args[0] === 'rebase') await writeFile(path.join(change.worktree, 'task.txt'), 'Changed during replay\n');
        return result;
      });
      return sandbox;
    });
    expect((await check(change)).status).toBe('unknown');
    expect(await readFile(path.join(change.worktree, 'task.txt'), 'utf8')).toBe('Changed during replay\n');
    fx.git('-C', change.worktree, 'restore', 'task.txt');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(2);

    const validate = worktrees.checkoutState;
    vi.spyOn(worktrees, 'checkoutState').mockImplementationOnce((repo, checkout) => {
      fx.git('commit', '--allow-empty', '-qm', 'Primary changed during validation');
      return validate(repo, checkout);
    });
    expect((await check(change)).status).toBe('unknown');
    expect(create).toHaveBeenCalledTimes(2);
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('keys conflict verdicts by the delivery boundary even when both heads stay the same', { timeout: longGitTimeout }, async () => {
    const change = await behind('worktree', true);
    const create = vi.spyOn(GitSandbox, 'create');
    const first = await check(change);
    expect(first).toMatchObject({ status: 'conflict', files: ['src/b.ts'] });
    first.files!.push('Not a real conflict');
    expect(await check(change)).toMatchObject({ status: 'conflict', files: ['src/b.ts'] });
    expect(create).toHaveBeenCalledTimes(1);
    await store.update((state) => {
      (state.workflow!.changes.find((row) => row.id === change.id)! as DevelopmentChange).sourceBase = first.sourceHead;
    });
    expect(await check(change)).toMatchObject({ sourceHead: first.sourceHead, developmentHead: first.developmentHead, status: 'ready' });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('invalidates source and inherited sandbox config and does not reuse conditional includes', { timeout: longGitTimeout }, async () => {
    const change = await behind();
    const create = vi.spyOn(GitSandbox, 'create');
    expect((await check(change)).status).toBe('ready');
    fx.git('-C', change.worktree, 'config', 'rebase.backend', 'apply');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(2);

    const global = path.join(data, 'gitconfig');
    await writeFile(global, '[merge]\n\tconflictStyle = diff3\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', global);
    expect((await check(change)).status).toBe('ready');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(3);

    await writeFile(global, '[includeIf "gitdir:never-matches"]\n\tpath = missing-config\n');
    expect((await check(change)).status).toBe('ready');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(5);
  });

  it('invalidates replay checks when shared repository configuration or attributes change', { timeout: longGitTimeout }, async () => {
    const change = await behind('shared', true);
    const create = vi.spyOn(GitSandbox, 'create');
    expect((await check(change)).status).toBe('conflict');
    expect((await check(change)).status).toBe('conflict');
    expect(create).toHaveBeenCalledTimes(1);

    const common = path.resolve(change.worktree, fx.git('-C', change.worktree, 'rev-parse', '--git-common-dir').trim());
    fx.git('-C', common, 'config', 'merge.conflictStyle', 'diff3');
    expect((await check(change)).status).toBe('conflict');
    expect(create).toHaveBeenCalledTimes(2);
    await mkdir(path.join(common, 'info'), { recursive: true });
    await writeFile(path.join(common, 'info', 'attributes'), '*.ts merge=union\n');
    expect((await check(change)).status).toBe('ready');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(4);
  });

  it('notices a newly created global attributes file that resolves a previously cached conflict', { timeout: longGitTimeout }, async () => {
    const change = await behind('worktree', true);
    const create = vi.spyOn(GitSandbox, 'create');
    expect((await check(change)).status).toBe('conflict');
    expect((await check(change)).status).toBe('conflict');
    expect(create).toHaveBeenCalledTimes(1);
    const attributes = path.join(data, 'config', 'git', 'attributes');
    await mkdir(path.dirname(attributes), { recursive: true });
    await writeFile(attributes, '*.ts merge=union\n');
    expect((await check(change)).status).toBe('ready');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(3);
  });

  it.each(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'])(
    'does not infer sandbox configuration from the parent when %s is relative',
    { timeout: longGitTimeout },
    async (variable) => {
      const change = await behind('worktree', true);
      const name = `${path.basename(data)}.gitconfig`;
      vi.stubEnv(variable, `../${name}`);
      const create = vi.spyOn(GitSandbox, 'create');
      expect((await check(change)).status).toBe('conflict');
      expect((await check(change)).status).toBe('conflict');
      expect(create).toHaveBeenCalledTimes(2);

      const attributes = path.join(data, 'union-attributes');
      await writeFile(attributes, '*.ts merge=union\n');
      // Only generated sandboxes resolve this relative config path to the operations
      // directory. Neither the source checkout nor the parent config probe sees it.
      await writeFile(path.join(data, 'operations', name), `[core]\n\tattributesFile = ${JSON.stringify(attributes.replaceAll('\\', '/'))}\n`);
      expect((await check(change)).status).toBe('ready');
      expect(create).toHaveBeenCalledTimes(3);
    },
  );

  it('reruns a trial after a clone directory is replaced with the same branch and commits', { timeout: longGitTimeout }, async () => {
    const change = await behind('clone');
    const create = vi.spyOn(GitSandbox, 'create');
    const first = await check(change);
    expect(first.status).toBe('ready');
    const previous = `${change.worktree}-previous`;
    checkouts.push(previous);
    await rename(change.worktree, previous);
    fx.git('clone', '-q', '--no-hardlinks', previous, change.worktree);
    await copyFile(path.join(previous, '.git', 'config'), path.join(change.worktree, '.git', 'config'));
    expect(await check(change)).toMatchObject({ sourceHead: first.sourceHead, developmentHead: first.developmentHead, status: 'ready' });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('keeps checks available when Git cannot reveal attribute paths', { timeout: longGitTimeout }, async () => {
    const change = await behind();
    const run = git.runGit;
    vi.spyOn(git, 'runGit').mockImplementation((args, options) => {
      if (args[0] === 'var') return Promise.reject(new Error('Unsupported Git variable'));
      return run(args, options);
    });
    const create = vi.spyOn(GitSandbox, 'create');
    expect((await check(change)).status).toBe('ready');
    expect((await check(change)).status).toBe('ready');
    expect(create).toHaveBeenCalledTimes(2);
  });
});
