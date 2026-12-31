import { describe, expect, it } from 'vitest';
import type { AgentReadiness } from '@warden/shared';
import { agentMenu, agentProblem, agentRemedy } from '../packages/vscode/src/agent-menu.js';
import type { WorkbenchState } from '../packages/vscode/src/model.js';

const state = (
  configuration: WorkbenchState['agentConfiguration'],
  readiness: AgentReadiness = { status: 'unchecked' },
  channel: 'acp' | 'anthropic' = 'acp',
) => ({ channel, agentConfiguration: configuration, agentReadiness: readiness, model: 'claude-sonnet-4-6' }) as WorkbenchState;
const rows = (value: WorkbenchState) => agentMenu(value, []).map((row) => [row.action, row.label, row.description]);

describe('agent menu', () => {
  it('leads an unconfigured ACP channel directly to config.jsonc and output', () => {
    const missing = state({ status: 'missing' });
    expect(agentProblem(missing)).toBeUndefined();
    expect(agentRemedy(missing)).toEqual({ action: 'config', label: 'Open Config' });
    expect(rows(missing)).toEqual([
      ['config', 'Open Config', 'Not Configured'],
      ['output', 'Show Output', undefined],
    ]);
  });

  it('reports invalid configuration on either channel and offers Open Config', () => {
    const invalidAcp = state({ status: 'invalid', message: 'Invalid JSON in config.jsonc' }, undefined, 'acp');
    expect(agentProblem(invalidAcp)).toBe('Invalid JSON in config.jsonc');
    expect(agentRemedy(invalidAcp)).toEqual({ action: 'config', label: 'Open Config' });
    expect(rows(invalidAcp)).toEqual([
      ['config', 'Open Config', 'Invalid Configuration'],
      ['output', 'Show Output', undefined],
    ]);

    const invalidAnthropic = state({ status: 'invalid', message: 'Invalid multiRunAgents' }, undefined, 'anthropic');
    expect(agentProblem(invalidAnthropic)).toBe('Invalid multiRunAgents');
    expect(agentRemedy(invalidAnthropic)).toEqual({ action: 'config', label: 'Open Config' });
    expect(rows(invalidAnthropic)[0]).toEqual(['config', 'Open Config', 'Invalid Configuration']);
  });

  it('keeps only runtime connection actions, Open Config, running processes and output on a configured ACP agent', () => {
    const profile = { id: 'agent', label: 'My agent', command: '/agent', args: [] };
    const ready = state({ status: 'configured', count: 1 }, { status: 'ready', profile } as AgentReadiness);
    expect(rows(ready)).toEqual([
      ['connect', 'Reconnect ACP', 'My agent · Connected'],
      ['disconnect', 'Disconnect ACP', undefined],
      ['config', 'Open Config', 'ACP'],
      ['output', 'Show Output', undefined],
    ]);
    expect(rows(state({ status: 'configured', count: 1 }, { status: 'error', profile } as AgentReadiness))[0]).toEqual([
      'connect',
      'Connect ACP',
      'My agent · Connection Failed',
    ]);
  });

  it('shows Open Config with the active Anthropic model and no ACP connection actions on the Messages API channel', () => {
    expect(rows(state({ status: 'missing' }, undefined, 'anthropic'))).toEqual([
      ['config', 'Open Config', 'Anthropic API · claude-sonnet-4-6'],
      ['output', 'Show Output', undefined],
    ]);
  });
});
