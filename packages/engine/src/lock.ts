import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WardenError } from './errors.js';
import { processExited } from './liveness.js';

const WAIT_MS = 5_000;
/** An owner record appears right after its directory; a younger lock without one is not abandoned. */
const SETTLE_MS = 2_000;

/**
 * A cross-process lock held for one short read-modify-write. The lock is a directory, which
 * only one process can create. A lock whose owner has exited is renamed away before removal,
 * so two waiting processes cannot both reclaim it.
 */
export async function withFileLock<T>(lock: string, action: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const owner = Number(await readFile(path.join(lock, 'owner'), 'utf8').catch(() => ''));
    const info = await stat(lock).catch(() => undefined);
    const age = Date.now() - (info?.mtimeMs ?? Date.now());
    const validOwner = Number.isSafeInteger(owner) && owner > 0;
    if ((validOwner ? processExited(owner, info?.mtimeMs) : age > SETTLE_MS) && age > 0) {
      const stale = `${lock}.stale-${randomUUID()}`;
      // Only one contender wins the rename; the others see ENOENT and try to create again.
      if (
        await rename(lock, stale).then(
          () => true,
          () => false,
        )
      )
        await rm(stale, { recursive: true, force: true });
      continue;
    }
    if (Date.now() > deadline) throw new WardenError(409, 'Another Warden window is changing this data. Try again.', 'operation_locked');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  try {
    await writeFile(path.join(lock, 'owner'), String(process.pid));
    return await action();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
