import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { DiagnosticLog } from '@warden/shared';
import { replaceFile } from './atomic.js';
import { withFileLock } from './lock.js';
import { dataDirectory } from './tasks.js';

function branchPlanRelativePath(branch: string | null): string {
  if (branch === null) return path.join('plans', 'no-branch', 'plan.md');
  const hash = createHash('sha1').update(branch).digest('hex').slice(0, 12);
  const slug =
    branch
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'branch';
  return path.join('plans', hash, `${slug}.md`);
}

/**
 * Branch-scoped Markdown planning documents stored in Warden's external data directory so
 * planning and step tracking never create untracked files in the user's repository.
 */
export class PlanStore {
  readonly directory: string;
  private readonly log: DiagnosticLog;

  constructor(
    readonly folder: string,
    directory = dataDirectory(folder),
    log = new DiagnosticLog(),
  ) {
    this.directory = directory;
    this.log = log.child({ component: 'plans' });
  }

  /** Absolute path of the Markdown plan file for the given branch (or detached / non-Git folder). */
  filePath(branch: string | null): string {
    return path.join(this.directory, branchPlanRelativePath(branch));
  }

  /** Root directory containing all branch plan subdirectories for this folder. */
  get plansDirectory(): string {
    return path.join(this.directory, 'plans');
  }

  /**
   * Returns the saved Markdown plan for `branch`, or `undefined` when missing or empty so a blank
   * placeholder file opened in an editor does not render as an active plan.
   */
  async read(branch: string | null): Promise<string | undefined> {
    const target = this.filePath(branch);
    const saved = await readFile(target, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (saved === undefined || saved.trim().length === 0) return undefined;
    return saved;
  }

  /** Ensures the branch plan file exists on disk so an editor can open and save it directly. */
  async ensureFile(branch: string | null): Promise<string> {
    const target = this.filePath(branch);
    await mkdir(path.dirname(target), { recursive: true });
    const handle = await open(target, 'a');
    await handle.close();
    return target;
  }

  /** Atomically writes or replaces the branch plan under a lock. Empty content clears the plan. */
  async write(branch: string | null, content: string): Promise<void> {
    if (content.trim().length === 0) {
      await this.clear(branch);
      return;
    }
    const target = this.filePath(branch);
    await withFileLock(`${target}.lock`, async () => {
      await replaceFile(target, content);
      this.log.write('info', 'plan.written', { branch: branch ?? 'none', length: content.length });
    });
  }

  /** Removes the saved plan for `branch`. */
  async clear(branch: string | null): Promise<void> {
    const target = this.filePath(branch);
    await withFileLock(`${target}.lock`, async () => {
      await rm(target, { force: true });
      this.log.write('info', 'plan.cleared', { branch: branch ?? 'none' });
    });
  }
}
