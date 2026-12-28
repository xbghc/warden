import { lstat, readFile } from 'node:fs/promises';
import { EditError, isPlanPath, parseEditList, planEdits, WARDEN_PLAN_PATH } from '@warden/shared';
import type { EditFailure, EditList } from '@warden/shared';
import { inspectDiskEditTarget, resolveInRoot, type DiskTargetInspection } from './session.js';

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
  const files = new Map<string, { preview: EditPreviewFile; inspection: DiskTargetInspection }>();
  for (const row of list.records) {
    if (files.has(row.path)) continue;
    if (isPlanPath(row.path)) {
      if (!options?.planFile) throw new EditError('invalid_input', 'Branch planning is not configured for this session.');
      const original = await readPlanFileContent(options.planFile);
      files.set(WARDEN_PLAN_PATH, {
        preview: { path: WARDEN_PLAN_PATH, absolute: options.planFile, original },
        inspection: original === undefined ? { state: 'missing' } : { state: 'file', content: original },
      });
      continue;
    }
    const { absolute } = await resolveInRoot(root, row.path);
    const inspection = await inspectDiskEditTarget(absolute, root);
    files.set(row.path, {
      preview: {
        path: row.path,
        absolute,
        original: inspection.state === 'file' ? inspection.content : undefined,
      },
      inspection,
    });
  }

  const preFailures: EditFailure[] = [];
  for (const row of list.records) {
    const entry = files.get(row.path)!;
    if (entry.inspection.state === 'parent_not_dir') {
      preFailures.push({ id: row.id, reason: `cannot access ${row.path} because a parent path is a file` });
    } else if (entry.inspection.state === 'non_file') {
      preFailures.push({
        id: row.id,
        reason: row.kind === 'file' ? `${row.path} now exists` : `${row.path} is not a regular file`,
      });
    }
  }

  const plan = planEdits(list, (file) => {
    const entry = files.get(file);
    if (!entry) return undefined;
    if (entry.inspection.state === 'file') return entry.inspection.content;
    if (entry.inspection.state === 'non_file') return '';
    return undefined;
  });

  if (preFailures.length === 0 && plan.ok) {
    for (const write of plan.writes) files.get(write.path)!.preview.proposed = write.content;
    return { files: [...files.values()].map((entry) => entry.preview), failures: [] };
  }

  const byId = new Map<number, EditFailure>();
  if (!plan.ok) for (const f of plan.failures) byId.set(f.id, f);
  for (const f of preFailures) byId.set(f.id, f);
  return {
    files: [...files.values()].map((entry) => entry.preview),
    failures: [...byId.values()].sort((a, b) => a.id - b.id),
  };
}
