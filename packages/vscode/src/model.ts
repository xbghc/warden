import type { AgentProcessInfo } from '@warden/engine';
import type { AcpBinding, AcpStatus, AgentConfiguration, AgentReadiness, Task } from '@warden/shared';
import type { CandidateRunSnapshot } from './acp/conversations.js';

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
  /** Whether the Option A Multi-Run icon toggle in the composer is active. */
  multiRunEnabled?: boolean;
  /** Number of candidate slots configured in `warden.multiRunAgents`. */
  multiRunCount?: number;
  /** User-selected face of the Workbench sidebar (`tasks` front or `plan` back). Never auto-flipped. */
  face?: 'tasks' | 'plan';
  /** Saved Markdown plan for the checked-out branch, if non-empty. */
  planMarkdown?: string;
  /** Previously submitted task prompts in chronological order for Up/Down recall in the composer. */
  inputHistory?: string[];
  /** Previously submitted plan prompts in chronological order for Up/Down recall on the Plan face. */
  planInputHistory?: string[];
  /** IDs of tasks created from the Plan face composer so they render in place on the Plan face. */
  planTasks?: string[];
  /** Normalized step key (`normalizePlanStepKey`) for tasks launched via a plan step's Start action. */
  stepTasks?: Record<string, string>;
  /** Tasks whose agent submitted edits and is waiting for the user (deduplicated task IDs). */
  reviewing: string[];
  /** Tasks currently connecting or running without a waiting submission. */
  running: string[];
  activity: Record<string, string>;
  details: Record<string, string>;
  /** Tasks currently awaiting an agent-assigned `set_title` name while actively running. */
  naming?: string[];
  /** Live active file and proposed edit count for running single-run tasks. */
  progress?: Record<string, { activeAction?: 'inspecting' | 'editing'; activeFile?: string; editCount: number }>;
  /** Number of inline diff comments queued per task while its agent is busy working. */
  queuedComments?: Record<string, number>;
  /** Per-task candidate snapshots when a task was started in Multi-Run mode. */
  candidates?: Record<string, CandidateRunSnapshot[]>;
  errors: WorkbenchError[];
}

export type AgentProcess =
  | (AgentProcessInfo & { kind: 'workbench'; status: AgentReadiness['status'] })
  | (AgentProcessInfo & { kind: 'task'; binding: AcpBinding; runId?: string; runLabel?: string; status: AcpStatus });
