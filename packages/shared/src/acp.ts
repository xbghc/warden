import type { AgentAuthMethod, AgentConfiguration, AgentIdentity, AgentReadiness } from './agent.js';

/**
 * A task run's identity. `folder` is the user's folder, which is the agent's working directory
 * and the root its edits apply to.
 */
export interface AcpBinding {
  folder: string;
  taskId: string;
  title: string;
  identity: string;
}

export type AcpProfileSummary = AgentIdentity;
export type AcpConfiguration = AgentConfiguration;
export type AcpReadiness = AgentReadiness;

export type AcpStatus = 'disconnected' | 'connecting' | 'connected' | 'running' | 'cancelling' | 'error';

export type AcpAuthMethod = AgentAuthMethod;

export type AcpConfigOption = {
  id: string;
  name: string;
  description?: string;
  category?: string;
} & (
  | { type: 'boolean'; currentValue: boolean }
  | {
      type: 'select';
      currentValue: string;
      options: { value: string; name: string; description?: string; group?: string }[];
    }
);

export interface AcpSessionModes {
  currentModeId: string;
  availableModes: { id: string; name: string; description?: string }[];
}
