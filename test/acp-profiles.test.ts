import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { parseAcpProfiles } from '../packages/vscode/src/acp/profiles.js';

const profile = { id: 'local-agent', label: 'Local agent', command: '/path/to/agent' };

describe('ACP executable profiles', () => {
  it('accepts named Zed and JetBrains agent entries with stable names and optional labels', () => {
    expect(
      parseAcpProfiles({
        'My Agent': { type: 'custom', command: '/agent', args: ['acp'], env: { OPTION: 'literal' } },
        'local-agent': { label: 'Renamed display', command: '/other' },
      }),
    ).toEqual([
      { id: 'My Agent', label: 'My Agent', command: '/agent', args: ['acp'], env: { OPTION: 'literal' } },
      { id: 'local-agent', label: 'Renamed display', command: '/other', args: [] },
    ]);
    expect(parseAcpProfiles({ 'local-agent': { label: profile.label, command: profile.command } })).toEqual(parseAcpProfiles([profile]));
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
    expect(parseAcpProfiles([configured])).toEqual([configured]);
    const { id, ...options } = configured;
    expect(parseAcpProfiles({ [id]: options })).toEqual([configured]);
  });

  it('supports no configured agent and an executable with no arguments', () => {
    expect(parseAcpProfiles(undefined)).toEqual([]);
    expect(parseAcpProfiles([])).toEqual([]);
    expect(parseAcpProfiles([profile])).toEqual([{ ...profile, args: [] }]);
  });

  it('accepts 40 profiles and rejects a 41st', () => {
    const agents = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`agent-${i}`, { command: '/agent' }]));
    expect(parseAcpProfiles(agents(40))).toHaveLength(40);
    expect(() => parseAcpProfiles(agents(41))).toThrow('40');
  });

  it('rejects duplicate identifiers even when they name different executables', () => {
    expect(() => parseAcpProfiles([profile, { ...profile, label: 'Other agent', command: '/another/agent' }])).toThrow('IDs must be unique');
  });

  it.each([
    ['unkeyed profile object', profile],
    ['invalid array entry', [null]],
    ['missing identifier', [{ label: 'Agent', command: '/agent' }]],
    ['identifier with a path separator', [{ ...profile, id: '../agent' }]],
    ['blank label', [{ ...profile, label: '  ' }]],
    ['blank executable', [{ ...profile, command: '  ' }]],
    ['NUL in executable', [{ ...profile, command: '/agent\0--argument' }]],
    ['shell command as argument list', [{ ...profile, args: '--acp --extra' }]],
    ['non-string argument', [{ ...profile, args: [true] }]],
    ['NUL in argument', [{ ...profile, args: ['--acp\0--extra'] }]],
    ['environment array', [{ ...profile, env: ['TOKEN=value'] }]],
    ['invalid environment name', [{ ...profile, env: { 'BAD=NAME': 'value' } }]],
    ['non-string environment value', [{ ...profile, env: { AGENT_FLAG: true } }]],
    ['NUL in environment value', [{ ...profile, env: { AGENT_FLAG: 'a\0b' } }]],
  ])('rejects malformed profiles: %s', (_name, input) => {
    expect(() => parseAcpProfiles(input)).toThrow();
  });
});
