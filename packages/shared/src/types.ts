/** How a task reaches its model. Chosen when the task is created and kept for its lifetime. */
export type TaskAgent = { kind: 'acp' } | { kind: 'anthropic'; model: string };

export interface Task {
  id: string;
  title: string;
  createdAt: string;
  agent: TaskAgent;
  /** `applied` once the user accepted a submission; the task and its agent session are over. */
  status: 'open' | 'applied';
}

/** The array order is the order the user arranged. Edit lists and conversations are separate files. */
export interface WardenState {
  schemaVersion: 2;
  tasks: Task[];
}
