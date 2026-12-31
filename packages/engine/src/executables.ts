import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** The real path of `candidate` when it is a file this user may execute. */
export type ExecutableProbe = (candidate: string) => string | undefined;

const probeExecutable: ExecutableProbe = (candidate) => {
  try {
    if (!statSync(candidate).isFile()) return undefined;
    accessSync(candidate, constants.X_OK);
    return realpathSync(candidate);
  } catch {
    // Not there, or not executable.
    return undefined;
  }
};

/** The path with its links resolved, or the path itself when it cannot be resolved. */
export function realOrSame(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

export function isInsidePath(pathApi: path.PlatformPath, child: string, parent: string): boolean {
  const relative = pathApi.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
}

/**
 * The directories of PATH that a program may be run from without running something the user's
 * folder supplies. Windows would search the current directory, which is the folder, and a relative
 * entry leads there on every system, so only absolute entries count. `npx`, `pnpm exec` and
 * `npm run` put the folder's own `node_modules/.bin` in PATH as an absolute entry, so a directory
 * in the folder, or one that resolves into it, is left out. `folders` holds the folder as given
 * and its real path.
 */
export function trustedSearchPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, folders: readonly string[]): string[] {
  const win = platform === 'win32';
  const pathApi = win ? path.win32 : path.posix;
  const raw = (win ? (env.Path ?? env.PATH) : env.PATH) ?? '';
  const trusted: string[] = [];
  for (const entry of raw.split(win ? ';' : ':')) {
    const dir = win ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!dir || !pathApi.isAbsolute(dir)) continue;
    const real = realOrSame(dir);
    if (folders.some((folder) => isInsidePath(pathApi, dir, folder) || isInsidePath(pathApi, real, folder))) continue;
    trusted.push(dir);
  }
  return trusted;
}

/**
 * Find the program `name` in the trusted search path. A file there that resolves into the folder,
 * through a link, is passed over as well.
 */
export function findExecutable(
  name: string,
  searchPath: readonly string[],
  platform: NodeJS.Platform,
  folders: readonly string[],
  probe: ExecutableProbe = probeExecutable,
): string | undefined {
  const win = platform === 'win32';
  const pathApi = win ? path.win32 : path.posix;
  for (const dir of searchPath) {
    const candidate = pathApi.join(dir, win ? `${name}.exe` : name);
    const real = probe(candidate);
    if (!real) continue;
    if (folders.some((folder) => isInsidePath(pathApi, real, folder))) continue;
    return candidate;
  }
  return undefined;
}

/** The user's environment with its search path reduced to `searchPath`, for a program that runs others. */
export function withSearchPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, searchPath: readonly string[]): NodeJS.ProcessEnv {
  const win = platform === 'win32';
  const reduced: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if ((win ? key.toUpperCase() : key) !== 'PATH') reduced[key] = value;
  }
  reduced[win ? 'Path' : 'PATH'] = searchPath.join(win ? ';' : ':');
  return reduced;
}
