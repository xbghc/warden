import type { AcpBinding, AcpStatus, AgentConfiguration, AgentReadiness, Task } from '@warden/shared';
import type { AgentProcessInfo } from './acp/contracts.js';

export type AgentChannel = 'acp' | 'anthropic';

export interface WorkbenchError {
  scope: string;
  message: string;
  code?: string;
}

/** Everything the native views render. Built fresh on each read; views compare signatures. */
export interface WorkbenchState {
  folder?: string;
  /** The branch the folder has checked out; null without a repository or on a detached HEAD. */
  branch: string | null;
  loading: boolean;
  tasks: Task[];
  channel: AgentChannel;
  model: string;
  agentConfiguration: AgentConfiguration;
  agentReadiness: AgentReadiness;
  ready: boolean;
  /** Tasks whose agent submitted edits and is waiting for the user. */
  reviewing: string[];
  /** Tasks currently connecting or running, excluding those waiting for review. */
  running: string[];
  activity: Record<string, string>;
  details: Record<string, string>;
  /** Number of inline diff comments queued per task while its agent is busy working. */
  queuedComments?: Record<string, number>;
  errors: WorkbenchError[];
}

export type AgentProcess =
  | (AgentProcessInfo & { kind: 'workbench'; status: AgentReadiness['status'] })
  | (AgentProcessInfo & { kind: 'task'; binding: AcpBinding; status: AcpStatus });
