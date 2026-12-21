import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { composeSlotPrompt, parseAcpProfiles, parseAllowedTools, parseMultiRunAgents, resolveMultiRunLabels } from '@warden/engine';

const profile = { label: 'Local agent', command: '/path/to/agent' };
const named = (options: Record<string, unknown>) => ({ 'local-agent': options });

describe('ACP executable profiles', () => {
  it('accepts named Zed and JetBrains agent entries plus ACP session options and tool allowlists', () => {
    expect(
      parseAcpProfiles({
        'My Agent': {
          type: 'custom',
          command: '/agent',
          args: ['acp'],
          env: { OPTION: 'literal' },
          model: 'deep',
          mode: 'code',
          thoughtLevel: 'high',
          configOptions: { thinking: true, budget: '8192' },
          allowedTools: ['read', 'mcp__docs__*'],
        },
        'local-agent': { label: 'Renamed display', command: '/other' },
      }),
    ).toEqual([
      {
        id: 'My Agent',
        label: 'My Agent',
        command: '/agent',
        args: ['acp'],
        env: { OPTION: 'literal' },
        model: 'deep',
        mode: 'code',
        thoughtLevel: 'high',
        configOptions: { thinking: true, budget: '8192' },
        allowedTools: ['read', 'mcp__docs__*'],
      },
      { id: 'local-agent', label: 'Renamed display', command: '/other', args: [] },
    ]);
    expect(parseAcpProfiles({})).toEqual([]);
  });

  it('ships a valid commented custom-agent example', () => {
    const file = new URL('../packages/vscode/examples/acp-agents.jsonc', import.meta.url);
    const parsed = ts.parseConfigFileTextToJson(file.pathname, readFileSync(file, 'utf8'));
    expect(parsed.error).toBeUndefined();
    expect(parseAcpProfiles(parsed.config['warden.acpAgents'])).toMatchObject([{ id: 'my-agent', command: '/absolute/path/to/acp-agent', args: [] }]);
  });

  it.each([
    { '': { command: '/agent' } },
    { '   ': { command: '/agent' } },
    { 'bad\nname': { command: '/agent' } },
    { ['x'.repeat(101)]: { command: '/agent' } },
    { agent: null },
    { agent: [] },
    { agent: { command: ' ' } },
    { agent: { command: '/agent', label: null } },
    { agent: { command: '/agent', args: '--acp' } },
    { agent: { command: '/agent', env: { OPTION: true } } },
    { agent: { command: '/agent', id: 'another-identity' } },
    { agent: { command: '/agent', type: 'registry' } },
    { agent: { command: '/agent', use_idea_mcp: true } },
    { agent: { command: '/agent', model: '' } },
    { agent: { command: '/agent', mode: '  ' } },
    { agent: { command: '/agent', thoughtLevel: 3 } },
    { agent: { command: '/agent', configOptions: [] } },
    { agent: { command: '/agent', configOptions: { thinking: 1 } } },
    { agent: { command: '/agent', configOptions: { '': true } } },
    { agent: { command: '/agent', allowedTools: 'read' } },
    { agent: { command: '/agent', allowedTools: [''] } },
    { agent_servers: { agent: { command: '/agent' } } },
    Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`agent-${i}`, { command: '/agent' }])),
  ])('rejects malformed or unsupported named profiles: %j', (value) => {
    expect(() => parseAcpProfiles(value)).toThrow();
  });

  it('keeps executable arguments and environment values literal rather than interpolating shell or editor expressions', () => {
    const configured = {
      ...profile,
      command: `/path with spaces/\${agent}/runner`,
      args: ['--acp', '$(echo literal)', `\${workspaceFolder}`, '`literal`', 'argument with spaces', ''],
      env: { AGENT_CONTEXT: `\${workspaceFolder}`, AGENT_OPTION: '$(echo literal)', EMPTY_VALUE: '' },
    };
    expect(parseAcpProfiles(named(configured))).toEqual([{ id: 'local-agent', ...configured }]);
  });

  it('supports no configured agent and an executable with no arguments', () => {
    expect(parseAcpProfiles(undefined)).toEqual([]);
    expect(parseAcpProfiles(named(profile))).toEqual([{ id: 'local-agent', ...profile, args: [] }]);
  });

  it('accepts 40 profiles and rejects a 41st', () => {
    const agents = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`agent-${i}`, { command: '/agent' }]));
    expect(parseAcpProfiles(agents(40))).toHaveLength(40);
    expect(() => parseAcpProfiles(agents(41))).toThrow('40');
  });

  it('validates global allowedTools lists', () => {
    expect(parseAllowedTools(['*', ' read ', 'mcp__docs__*'])).toEqual(['*', 'read', 'mcp__docs__*']);
    expect(parseAllowedTools([])).toEqual([]);
    for (const invalid of [null, 'read', [''], ['bad\nname'], Array.from({ length: 201 }, () => 'read')]) {
      expect(() => parseAllowedTools(invalid)).toThrow();
    }
  });

  it.each([
    ['an empty array', []],
    ['an array of profiles', [{ id: 'local-agent', ...profile }]],
    ['a string', '/path/to/agent'],
    ['null', null],
  ])('rejects %s in place of the object of named agents', (_name, input) => {
    expect(() => parseAcpProfiles(input)).toThrow('must be an object of named agents');
  });

  it.each([
    ['unkeyed profile object', profile],
    ['blank label', named({ ...profile, label: '  ' })],
    ['blank executable', named({ ...profile, command: '  ' })],
    ['NUL in executable', named({ ...profile, command: '/agent\0--argument' })],
    ['shell command as argument list', named({ ...profile, args: '--acp --extra' })],
    ['non-string argument', named({ ...profile, args: [true] })],
    ['NUL in argument', named({ ...profile, args: ['--acp\0--extra'] })],
    ['environment array', named({ ...profile, env: ['TOKEN=value'] })],
    ['invalid environment name', named({ ...profile, env: { 'BAD=NAME': 'value' } })],
    ['non-string environment value', named({ ...profile, env: { AGENT_FLAG: true } })],
    ['NUL in environment value', named({ ...profile, env: { AGENT_FLAG: 'a\0b' } })],
  ])('rejects malformed profiles: %s', (_name, input) => {
    expect(() => parseAcpProfiles(input)).toThrow();
  });

  it('parses multiRunAgents entries, derives unique candidate labels and composes per-slot prompts', () => {
    expect(parseMultiRunAgents(undefined)).toEqual([]);
    const slots = parseMultiRunAgents([
      { agent: 'claude', prompt: '  Keep the diff minimal.  ' },
      { agent: 'claude', prompt: 'Add thorough edge-case handling.' },
      { agent: 'codex', label: 'Codex Fast' },
      { agent: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(slots).toEqual([
      { agent: 'claude', prompt: 'Keep the diff minimal.' },
      { agent: 'claude', prompt: 'Add thorough edge-case handling.' },
      { agent: 'codex', label: 'Codex Fast' },
      { agent: 'anthropic', model: 'claude-sonnet-4-6' },
    ]);
    expect(resolveMultiRunLabels(slots)).toEqual(['claude #1', 'claude #2', 'Codex Fast', 'claude-sonnet-4-6']);
    expect(composeSlotPrompt('Fix retry bug', undefined)).toBe('Fix retry bug');
    expect(composeSlotPrompt('Fix retry bug', '  No new dependencies.  ')).toBe(
      'Fix retry bug\n\nAdditional instructions for this implementation:\nNo new dependencies.',
    );

    for (const invalid of [
      null,
      {},
      [null],
      [{}],
      [{ agent: '   ' }],
      [{ agent: 'bad\nagent' }],
      [{ agent: 'claude', model: 'not-allowed-on-acp' }],
      [{ agent: 'claude', extra: true }],
      [{ agent: 'claude', label: '' }],
      [{ agent: 'claude', prompt: 'a\0b' }],
      Array.from({ length: 9 }, () => ({ agent: 'claude' })),
    ]) {
      expect(() => parseMultiRunAgents(invalid)).toThrow();
    }
  });
});
