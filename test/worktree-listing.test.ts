import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listWorktreesAll, resolveRepo } from '../packages/engine/src/repo.js';
import { makeFixtureRepo, type FixtureRepo } from './fixtures/make-repo.js';

let fx: FixtureRepo;
let shim: string;
const inherited = process.env.PATH;

/**
 * Git 2.47 dies in these ways when `worktree list` overlaps another process adding and removing a
 * linked worktree: on the entry it was reading, on one of the entry's files, or on `worktrees/`
 * itself once the last entry is gone; each message here was observed from Git. The overlap
 * is a few system calls wide, so a stand-in `git` reproduces the failure for a set number of
 * listings and then hands over to the real one.
 */
async function failListings(times: number, message: (gitDir: string) => string) {
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const gitDir = path.join(fx.root, '.git');
  await writeFile(path.join(shim, 'failures'), String(times));
  await writeFile(path.join(shim, 'listings'), '');
  await writeFile(
    path.join(shim, 'git'),
    `#!/bin/sh
case "$*" in
  *"worktree list"*)
    printf x >> "${shim}/listings"
    left=$(cat "${shim}/failures")
    if [ "$left" -gt 0 ]; then
      echo $((left - 1)) > "${shim}/failures"
      echo "${message(gitDir)}" >&2
      exit 128
    fi;;
esac
exec "${real}" "$@"
`,
  );
  await chmod(path.join(shim, 'git'), 0o755);
  process.env.PATH = `${shim}${path.delimiter}${inherited}`;
}
const listings = async () => (await readFile(path.join(shim, 'listings'), 'utf8')).length;

beforeEach(async () => {
  fx = await makeFixtureRepo('warden-worktree-listing-');
  shim = await realpath(await mkdtemp(path.join(os.tmpdir(), 'warden-git-shim-')));
});

afterEach(async () => {
  process.env.PATH = inherited;
  await rm(shim, { recursive: true, force: true });
  await fx.cleanup();
});

// The stand-in is a shell script.
describe.skipIf(process.platform === 'win32')('worktree listing beside a concurrent worktree removal', () => {
  it.each([
    ['the worktrees directory', (gitDir: string) => `fatal: Invalid path '${gitDir}/worktrees': No such file or directory`],
    ['one entry', (gitDir: string) => `fatal: Invalid path '${gitDir}/worktrees/git-a1B2c3': No such file or directory`],
    ["an entry's common directory file", () => 'fatal: failed to read .git/worktrees/git-a1B2c3/commondir: No such file or directory'],
    ["an entry's common directory file, with the error cleared", () => 'fatal: failed to read .git/worktrees/git-a1B2c3/commondir: Success'],
    ["an entry's lock file", () => "fatal: failed to read '.git/worktrees/git-a1B2c3/locked': No such file or directory"],
  ])('reads the listing again when %s vanished under Git', async (_name, message) => {
    const ctx = await resolveRepo(fx.root);
    await failListings(2, message);
    expect(await listWorktreesAll(ctx)).toEqual([expect.objectContaining({ path: fx.root, isMain: true })]);
    expect(await listings()).toBe(3);
  });

  it('gives up on a listing that keeps failing the same way', async () => {
    const ctx = await resolveRepo(fx.root);
    await failListings(100, (gitDir) => `fatal: Invalid path '${gitDir}/worktrees': No such file or directory`);
    await expect(listWorktreesAll(ctx)).rejects.toThrow(/Invalid path/);
    expect(await listings()).toBe(5);
  });

  it('does not repeat a listing that failed for another reason', async () => {
    const ctx = await resolveRepo(fx.root);
    await failListings(1, () => 'fatal: not a git repository (or any of the parent directories): .git');
    await expect(listWorktreesAll(ctx)).rejects.toThrow(/not a git repository/);
    expect(await listings()).toBe(1);
  });
});
