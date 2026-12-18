import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkedOut } from './branch.js';

describe('checkedOut', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'warden-branch-'));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const repository = async (directory: string, head: string) => {
    await mkdir(path.join(directory, '.git'), { recursive: true });
    await writeFile(path.join(directory, '.git', 'HEAD'), head);
  };

  it('reads the branch, including one with slashes, from the folder or a parent', async () => {
    await repository(root, 'ref: refs/heads/feature/edit-lists\n');
    expect(await checkedOut(root)).toEqual({ branch: 'feature/edit-lists', gitDirectory: path.join(root, '.git') });
    await mkdir(path.join(root, 'packages', 'app'), { recursive: true });
    expect((await checkedOut(path.join(root, 'packages', 'app'))).branch).toBe('feature/edit-lists');
  });

  it('follows the pointer file of a linked worktree', async () => {
    const real = path.join(root, 'main', '.git', 'worktrees', 'side');
    await mkdir(real, { recursive: true });
    await writeFile(path.join(real, 'HEAD'), 'ref: refs/heads/side\n');
    const worktree = path.join(root, 'side');
    await mkdir(worktree);
    await writeFile(path.join(worktree, '.git'), `gitdir: ${path.relative(worktree, real)}\n`);
    expect(await checkedOut(worktree)).toEqual({ branch: 'side', gitDirectory: real });
  });

  it('reports no branch on a detached HEAD, a missing HEAD or a broken pointer', async () => {
    await repository(root, '4b825dc642cb6eb9a060e54bf8d69288fbee4904\n');
    expect((await checkedOut(root)).branch).toBeNull();
    const empty = path.join(root, 'empty');
    await mkdir(path.join(empty, '.git'), { recursive: true });
    expect(await checkedOut(empty)).toEqual({ branch: null });
    const broken = path.join(root, 'broken');
    await mkdir(broken);
    await writeFile(path.join(broken, '.git'), 'not a pointer\n');
    expect(await checkedOut(broken)).toEqual({ branch: null });
  });
});
