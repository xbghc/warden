import type { AcpStatus, AgentReadiness } from '@warden/shared';
import type { AgentProcess, WorkbenchState } from './model.js';

export type AgentMenuAction =
  | 'connect'
  | 'cancel'
  | 'authenticate'
  | 'disconnect'
  | 'profiles'
  | 'allowedTools'
  | 'multiRun'
  | 'channel'
  | 'model'
  | 'example'
  | 'processes'
  | 'output';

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

/** What keeps the ACP agent from being available, in the words the agent or the settings gave. */
export function agentProblem(state: WorkbenchState): string | undefined {
  if (state.channel !== 'acp') return undefined;
  if (state.agentConfiguration.status === 'invalid') return state.agentConfiguration.message;
  const { status, message } = state.agentReadiness;
  if (status === 'error') return message ?? 'The agent connection failed.';
  if (status === 'authentication_required') return message ?? 'The agent requires authentication.';
  return undefined;
}

/** The action that answers the current problem, also offered on its notification. */
export function agentRemedy(state: WorkbenchState): AgentMenuItem {
  const { agentConfiguration: configuration, agentReadiness: readiness } = state;
  if (configuration.status === 'invalid') return { action: 'profiles', label: 'Fix Agent Configuration' };
  if (configuration.status === 'missing') return { action: 'profiles', label: 'Add Agent Profile' };
  if (readiness.status === 'checking') return { action: 'cancel', label: 'Cancel Connection' };
  if (readiness.status === 'authentication_required' && readiness.authMethods?.length) return { action: 'authenticate', label: 'Authenticate Agent' };
  return { action: 'connect', label: readiness.status === 'ready' ? 'Reconnect ACP' : 'Connect ACP' };
}

/** Everything the former Settings view offered, reduced to what the current state can use. */
export function agentMenu(state: WorkbenchState, processes: AgentProcess[]): AgentMenuItem[] {
  const { agentConfiguration: configuration, agentReadiness: readiness } = state;
  const items: AgentMenuItem[] = [];
  if (state.channel === 'acp') {
    const status =
      configuration.status === 'configured'
        ? connectionLabels[readiness.status]
        : configuration.status === 'invalid'
          ? 'Invalid Configuration'
          : 'Not Configured';
    items.push({ ...agentRemedy(state), description: [readiness.profile?.label, status].filter(Boolean).join(' · ') });
    if (configuration.status === 'configured' && (readiness.status === 'ready' || readiness.status === 'authentication_required'))
      items.push({ action: 'disconnect', label: 'Disconnect ACP' });
    // Without a valid profile the remedy above already opens the profile settings.
    if (configuration.status === 'configured') {
      items.push({ action: 'profiles', label: 'Agent Profiles' });
      items.push({ action: 'allowedTools', label: 'Allowed Tools' });
      items.push({
        action: 'multiRun',
        label: 'Multi-Run Agents',
        ...(state.multiRunCount ? { description: `${state.multiRunCount} configured` } : {}),
      });
    }
    items.push({ action: 'example', label: 'Custom Agent Example' });
  }
  if (processes.length) items.push({ action: 'processes', label: 'Agent Processes', description: `${processes.length} running` });
  items.push({ action: 'channel', label: 'Agent Channel', description: state.channel === 'anthropic' ? 'Anthropic API' : 'ACP' });
  if (state.channel === 'anthropic') {
    items.push({ action: 'model', label: 'Model', description: state.model });
    items.push({
      action: 'multiRun',
      label: 'Multi-Run Agents',
      ...(state.multiRunCount ? { description: `${state.multiRunCount} configured` } : {}),
    });
  }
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
