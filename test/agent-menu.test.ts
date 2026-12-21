import { describe, expect, it } from 'vitest';
import type { AgentReadiness } from '@warden/shared';
import { agentMenu, agentRemedy } from '../packages/vscode/src/agent-menu.js';
import type { WorkbenchState } from '../packages/vscode/src/model.js';

const state = (
  configuration: WorkbenchState['agentConfiguration'],
  readiness: AgentReadiness = { status: 'unchecked' },
  channel: 'acp' | 'anthropic' = 'acp',
) => ({ channel, agentConfiguration: configuration, agentReadiness: readiness, model: 'model-id' }) as WorkbenchState;
const rows = (value: WorkbenchState) => agentMenu(value, []).map((row) => [row.action, row.label, row.description]);

describe('agent menu', () => {
  it('leads an unconfigured ACP channel to the profile settings and the example, and names no agent', () => {
    const missing = state({ status: 'missing' });
    expect(agentRemedy(missing)).toEqual({ action: 'profiles', label: 'Add Agent Profile' });
    expect(rows(missing)).toEqual([
      ['profiles', 'Add Agent Profile', 'Not Configured'],
      ['example', 'Custom Agent Example', undefined],
      ['channel', 'Agent Channel', 'ACP'],
      ['output', 'Show Output', undefined],
    ]);
  });

  it('offers the profile settings once for an invalid configuration', () => {
    const invalid = state({ status: 'invalid', message: 'Agent args must be an array of strings.' });
    expect(rows(invalid).filter(([action]) => action === 'profiles')).toEqual([['profiles', 'Fix Agent Configuration', 'Invalid Configuration']]);
  });

  it('keeps the profile, tool and multi-run settings beside the connection actions of a configured agent', () => {
    const profile = { id: 'agent', label: 'My agent', command: '/agent', args: [] };
    const ready = { ...state({ status: 'configured', count: 1 }, { status: 'ready', profile } as AgentReadiness), multiRunCount: 3 };
    expect(rows(ready)).toEqual([
      ['connect', 'Reconnect ACP', 'My agent · Connected'],
      ['disconnect', 'Disconnect ACP', undefined],
      ['profiles', 'Agent Profiles', undefined],
      ['allowedTools', 'Allowed Tools', undefined],
      ['multiRun', 'Multi-Run Agents', '3 configured'],
      ['example', 'Custom Agent Example', undefined],
      ['channel', 'Agent Channel', 'ACP'],
      ['output', 'Show Output', undefined],
    ]);
    expect(rows(state({ status: 'configured', count: 1 }, { status: 'error', profile } as AgentReadiness))[0]).toEqual([
      'connect',
      'Connect ACP',
      'My agent · Connection Failed',
    ]);
  });

  it('shows no ACP action on the Messages API channel while still offering Multi-Run Agents', () => {
    expect(rows(state({ status: 'missing' }, undefined, 'anthropic')).map(([action]) => action)).toEqual(['channel', 'model', 'multiRun', 'output']);
  });
});
