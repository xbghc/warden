import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export interface CheckedOut {
  /** The checked-out branch; null without a repository or on a detached HEAD. */
  branch: string | null;
  /** The directory whose `HEAD` names the branch, for watching checkouts. */
  gitDirectory?: string;
}

async function gitDirectory(folder: string): Promise<string | undefined> {
  for (let directory = path.resolve(folder); ; directory = path.dirname(directory)) {
    const entry = path.join(directory, '.git');
    const found = await stat(entry).catch(() => undefined);
    if (found?.isDirectory()) return entry;
    // A linked worktree or submodule holds a file that points at its real directory.
    if (found?.isFile()) {
      const pointer = /^gitdir: (.+)$/m.exec(await readFile(entry, 'utf8'))?.[1]?.trim();
      return pointer ? path.resolve(directory, pointer) : undefined;
    }
    if (path.dirname(directory) === directory) return undefined;
  }
}

/** Reads which branch the folder has checked out from the repository's files; runs no Git command. */
export async function checkedOut(folder: string): Promise<CheckedOut> {
  try {
    const directory = await gitDirectory(folder);
    if (!directory) return { branch: null };
    const head = await readFile(path.join(directory, 'HEAD'), 'utf8');
    return { branch: /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() || null, gitDirectory: directory };
  } catch {
    // An unreadable repository is treated like no repository: tasks then belong to no branch.
    return { branch: null };
  }
}
