import { lstat, readFile } from 'node:fs/promises';
import { EditError, isPlanPath, parseEditList, planEdits, WARDEN_PLAN_PATH } from '@warden/shared';
import type { EditFailure, EditList } from '@warden/shared';
import { resolveInRoot } from './session.js';

export interface EditPreviewFile {
  path: string;
  absolute: string;
  /** Undefined when the file does not exist yet. */
  original?: string;
  /** Undefined when one of this file's edits no longer matches. */
  proposed?: string;
}
export interface EditPreview {
  files: EditPreviewFile[];
  failures: EditFailure[];
}
export interface PreviewEditsOptions {
  /** External file path backing `warden:plan.md` for this task's branch. */
  planFile?: string;
}

export async function readEditList(file: string): Promise<EditList | undefined> {
  const saved = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  return saved === undefined ? undefined : parseEditList(JSON.parse(saved));
}

export async function readPlanFileContent(planFile: string): Promise<string | undefined> {
  const info = await lstat(planFile).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  const saved = await readFile(planFile, 'utf8');
  return saved.trim().length > 0 ? saved : undefined;
}

/** What accepting the list would write, computed against the files as they are now. Writes nothing. */
export async function previewEdits(root: string, list: EditList, options?: PreviewEditsOptions): Promise<EditPreview> {
  const files = new Map<string, EditPreviewFile>();
  for (const row of list.records) {
    if (files.has(row.path)) continue;
    if (isPlanPath(row.path)) {
      if (!options?.planFile) throw new EditError('invalid_input', 'Branch planning is not configured for this session.');
      const original = await readPlanFileContent(options.planFile);
      files.set(WARDEN_PLAN_PATH, { path: WARDEN_PLAN_PATH, absolute: options.planFile, original });
      continue;
    }
    const { absolute } = await resolveInRoot(root, row.path);
    const info = await lstat(absolute).catch(() => undefined);
    files.set(row.path, { path: row.path, absolute, original: info?.isFile() ? await readFile(absolute, 'utf8') : undefined });
  }
  const plan = planEdits(list, (file) => files.get(file)?.original);
  if (plan.ok) for (const write of plan.writes) files.get(write.path)!.proposed = write.content;
  return { files: [...files.values()], failures: plan.ok ? [] : plan.failures };
}
