import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { findExecutable, isInsidePath, realOrSame, trustedSearchPath, withSearchPath } from '@warden/engine';
import type { ExecutableProbe } from '@warden/engine';

/** Below this width two columns of code are too narrow to read, so the diff stays unified. */
const SIDE_BY_SIDE_MIN_COLUMNS = 120;

export interface PagerLaunch {
  /** Absolute path of the `delta` executable. */
  command: string;
  args: string[];
  /**
   * Where delta starts: the user's home directory, never the folder under review. delta looks for
   * a Git repository from its working directory and takes options from that repository's
   * `.git/config`, where `[delta] pager` names a command to run. Started in the home directory it
   * reads the user's own Git configuration, their delta theme included, and nothing the folder
   * supplies.
   */
  cwd: string;
  /**
   * The environment delta runs in: the user's, with the search path reduced to the directories
   * Warden itself would look in. delta finds its own pager (`less`) through that path.
   */
  env: NodeJS.ProcessEnv;
}

/**
 * The renderer for a review printed to an interactive terminal, or undefined when the review is
 * printed as it is: output that is piped, `--json`, colors turned off, or no `delta` installed.
 */
export function resolvePager(options: {
  isTTY: boolean;
  color: boolean;
  json: boolean;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  columns: number | undefined;
  /** The user's home directory. */
  home: string;
  /** The folder under review. */
  folder: string;
  probe?: ExecutableProbe;
}): PagerLaunch | undefined {
  if (!options.isTTY || !options.color || options.json) return undefined;
  const win = options.platform === 'win32';
  const pathApi = win ? path.win32 : path.posix;
  // Links are resolved on both sides, so a home directory or a folder reached through one is
  // compared by where it really is.
  const folders = [options.folder, realOrSame(options.folder)];
  const home = realOrSame(options.home);
  // delta starts in the home directory to stay clear of the folder's Git configuration. When the
  // folder is the home directory or holds it, there is no such place, and the review is printed plain.
  if (folders.some((folder) => isInsidePath(pathApi, home, folder))) return undefined;
  const searchPath = trustedSearchPath(options.env, options.platform, folders);
  const command = findExecutable('delta', searchPath, options.platform, folders, options.probe);
  if (!command) return undefined;

  return {
    command,
    // What a review needs on top of the user's delta configuration: stepping from file to file,
    // line numbers, and two columns when the terminal has room for them. In a narrower terminal
    // the layout is left to that configuration.
    args: ['--navigate', '--line-numbers', ...((options.columns ?? 0) >= SIDE_BY_SIDE_MIN_COLUMNS ? ['--side-by-side'] : [])],
    cwd: home,
    env: withSearchPath(options.env, options.platform, searchPath),
  };
}

/**
 * Hand `text` to the pager and wait until the user leaves it. Resolves true only when the pager
 * ended with success, which is also how delta ends when the user quits before the last page.
 * Anything else resolves false and the caller prints the review itself: a pager that could not be
 * started, one that stopped on its own configuration, or another program that happens to be
 * called `delta`. Showing the review twice is the lesser fault next to not showing it.
 */
export function writeThroughPager(text: string, pager: PagerLaunch, stdout: Writable, stderr: Writable): Promise<boolean> {
  return new Promise((resolve) => {
    // The pager needs the terminal itself to size its columns and page; streams that are not the
    // process's own (a test, an embedding host) get its output forwarded instead.
    const ownsTerminal = stdout === process.stdout;
    let child: ChildProcess;
    try {
      child = spawn(pager.command, pager.args, {
        cwd: pager.cwd,
        stdio: ['pipe', ownsTerminal ? 'inherit' : 'pipe', ownsTerminal ? 'inherit' : 'pipe'],
        env: pager.env,
        windowsHide: true,
      });
    } catch {
      // Node reports a missing file through the `error` event and throws most other failures
      // from spawn itself, as macOS does for a file that is not a program.
      resolve(false);
      return;
    }
    // Ctrl-C reaches the whole foreground group. The pager handles it itself; if this process
    // ended on it, the shell would take the terminal back while the pager still draws on it.
    const ignoreInterrupt = () => {};
    process.on('SIGINT', ignoreInterrupt);
    let settled = false;
    const settle = (started: boolean) => {
      if (settled) return;
      settled = true;
      process.off('SIGINT', ignoreInterrupt);
      resolve(started);
    };
    child.once('error', () => settle(false));
    child.once('close', (code) => settle(code === 0));
    child.stdout?.on('data', (chunk: Buffer) => stdout.write(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.write(chunk));
    // Quitting the pager before it read everything closes the pipe; that is the user's choice.
    child.stdin?.on('error', () => {});
    child.stdin?.end(text);
  });
}
