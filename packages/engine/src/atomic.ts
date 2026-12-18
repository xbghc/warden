import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ATTEMPTS = 6;

/**
 * Replace a file's content so that readers see the old or the new content, never a part.
 * On Windows a reader or scanner holding the file open briefly blocks the replacement.
 */
export async function replaceFile(file: string, contents: string, move: typeof rename = rename): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        await move(temporary, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt + 1 >= ATTEMPTS || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error;
        // Retry the same temporary file, so the previous content stays readable until the rename succeeds.
        await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
