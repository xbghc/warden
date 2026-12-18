import { createHash } from 'node:crypto';
import type { TaskStore } from '@warden/engine';
import type { AcpBinding } from '@warden/shared';

/** A conversation belongs to one task of one folder; a deleted and recreated task is a new one. */
export async function resolveAcpBinding(store: TaskStore, taskId: string): Promise<AcpBinding> {
  const task = await store.task(taskId);
  const identity = createHash('sha256')
    .update(JSON.stringify([store.folder, task.id, task.createdAt]))
    .digest('hex');
  return { repository: store.folder, taskId, title: task.title, identity };
}

export function sameAcpBinding(a: AcpBinding, b: AcpBinding): boolean {
  return a.repository === b.repository && a.taskId === b.taskId && a.identity === b.identity;
}

export async function validateAcpBinding(store: TaskStore, binding: AcpBinding) {
  const current = await resolveAcpBinding(store, binding.taskId);
  if (!sameAcpBinding(current, binding)) throw new Error('This task was replaced. Reopen the task conversation.');
}
