/** How a task reaches its model. Chosen when the task is created and kept for its lifetime. */
export type TaskAgent = { kind: 'acp' } | { kind: 'anthropic'; model: string; providerId?: string; providerLabel?: string };

export interface Task {
  id: string;
  title: string;
  createdAt: string;
  agent: TaskAgent;
  /** `applied` once the user accepted a submission; the task and its agent session are over. */
  status: 'open' | 'applied';
  /**
   * The branch checked out when the task was created. The agent's edits are written against that
   * branch's files, so the task continues only there. Null belongs to no branch: a folder without a
   * repository, a detached HEAD, or a task saved before branches were recorded.
   */
  branch: string | null;
}

/** The array order is the order the user arranged. Edit lists and conversations are separate files. */
export interface WardenState {
  schemaVersion: 3;
  tasks: Task[];
}
