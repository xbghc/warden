import type { AcpStatus, AgentReadiness } from '@warden/shared';
import type { AgentProcess, WorkbenchState } from './model.js';

export type AgentMenuAction = 'connect' | 'cancel' | 'authenticate' | 'disconnect' | 'config' | 'processes' | 'output';

export interface AgentMenuItem {
  action: AgentMenuAction;
  label: string;
  description?: string;
}

const connectionLabels: Record<AgentReadiness['status'], string> = {
  unchecked: 'Disconnected',
  checking: 'Connecting…',
  authentication_required: 'Authentication Required',
  ready: 'Connected',
  error: 'Connection Failed',
};

const processLabels: Record<AgentReadiness['status'] | AcpStatus, string> = {
  unchecked: 'Disconnected',
  disconnected: 'Disconnected',
  checking: 'Connecting',
  connecting: 'Connecting',
  authentication_required: 'Authentication Required',
  ready: 'Idle',
  connected: 'Idle',
  running: 'Running',
  cancelling: 'Stopping',
  error: 'Failed',
};

/** What keeps the configured agent from being available, in the words the agent or config gave. */
export function agentProblem(state: WorkbenchState): string | undefined {
  if (state.agentConfiguration.status === 'invalid') return state.agentConfiguration.message;
  if (state.channel !== 'acp') return undefined;
  const { status, message } = state.agentReadiness;
  if (status === 'error') return message ?? 'The agent connection failed.';
  if (status === 'authentication_required') return message ?? 'The agent requires authentication.';
  return undefined;
}

/** The action that answers the current problem, also offered on its notification. */
export function agentRemedy(state: WorkbenchState): AgentMenuItem {
  const { agentConfiguration: configuration, agentReadiness: readiness } = state;
  if (configuration.status === 'invalid' || configuration.status === 'missing') return { action: 'config', label: 'Open Config' };
  if (readiness.status === 'checking') return { action: 'cancel', label: 'Cancel Connection' };
  if (readiness.status === 'authentication_required' && readiness.authMethods?.length) return { action: 'authenticate', label: 'Authenticate Agent' };
  return { action: 'connect', label: readiness.status === 'ready' ? 'Reconnect ACP' : 'Connect ACP' };
}

/** Runtime connection/process actions plus direct access to the user configuration file. */
export function agentMenu(state: WorkbenchState, processes: AgentProcess[]): AgentMenuItem[] {
  const { agentConfiguration: configuration, agentReadiness: readiness } = state;
  const items: AgentMenuItem[] = [];
  if (state.channel === 'acp' && configuration.status === 'configured') {
    const status = connectionLabels[readiness.status];
    items.push({ ...agentRemedy(state), description: [readiness.profile?.label, status].filter(Boolean).join(' · ') });
    if (readiness.status === 'ready' || readiness.status === 'authentication_required') {
      items.push({ action: 'disconnect', label: 'Disconnect ACP' });
    }
    items.push({ action: 'config', label: 'Open Config', description: 'ACP' });
  } else if (state.channel === 'acp') {
    const status = configuration.status === 'invalid' ? 'Invalid Configuration' : 'Not Configured';
    items.push({ action: 'config', label: 'Open Config', description: status });
  } else {
    const providerTitle = !state.providerId || state.providerId === 'anthropic' ? 'Anthropic API' : (state.providerLabel ?? state.providerId);
    const status = configuration.status === 'invalid' ? 'Invalid Configuration' : `${providerTitle} · ${state.model}`;
    items.push({ action: 'config', label: 'Open Config', description: status });
  }
  if (processes.length) items.push({ action: 'processes', label: 'Agent Processes', description: `${processes.length} running` });
  items.push({ action: 'output', label: 'Show Output' });
  return items;
}

export function processRow(process: AgentProcess): { label: string; description: string; detail: string } {
  return {
    label: process.kind === 'task' ? process.binding.title : 'Workbench',
    description: `${process.profile.label} · ${processLabels[process.status]} · PID ${process.pid}`,
    detail: `Started ${new Date(process.startedAt).toLocaleString()} · ${process.profile.command}`,
  };
}
