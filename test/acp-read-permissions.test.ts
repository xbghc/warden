import { describe, expect, it } from 'vitest';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { decidePermission, declineMutation, mergeToolCallUpdate, toolMatchesAllowlist } from '@warden/engine';

const defaultOptions: RequestPermissionRequest['options'] = [
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
];

function request(
  toolCall: Partial<RequestPermissionRequest['toolCall']>,
  options: RequestPermissionRequest['options'] = defaultOptions,
): RequestPermissionRequest {
  return {
    sessionId: 'task',
    toolCall: { toolCallId: 'call-1', ...toolCall },
    options,
  };
}

describe('ACP deterministic tool permissions', () => {
  it('always approves Warden edit tools once, even when allowedTools is empty', () => {
    for (const toolCall of [
      { kind: 'edit' as const, name: 'add_edit' },
      { kind: 'edit' as const, name: 'mcp__warden__add_file' },
      { kind: 'other' as const, name: 'warden/remove_edit' },
      { kind: 'other' as const, name: 'warden:submit' },
      { kind: 'other' as const, name: 'mcp__warden__set_title' },
      { kind: 'edit' as const, title: 'warden: add_edit' },
      { kind: 'other' as const, title: 'warden: set_title' },
    ]) {
      expect(decidePermission(request(toolCall), [])).toEqual({
        decision: 'own_tool',
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
    }
    expect(decidePermission(request({ kind: 'read', name: 'mcp__warden__read_plan' }), [])).toEqual({
      decision: 'declined',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
  });

  it('never treats execute or diff/terminal requests as Warden edit tools', () => {
    expect(decidePermission(request({ kind: 'execute', name: 'add_edit' }), ['*'])).toEqual({
      decision: 'declined_mutation',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
    expect(decidePermission(request({ kind: 'execute', name: 'set_title' }), ['*'])).toEqual({
      decision: 'declined_mutation',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
    expect(decidePermission(request({ kind: 'edit', title: 'warden: add_edit', content: [{ type: 'terminal', terminalId: 't' }] }), ['*'])).toEqual({
      decision: 'declined_mutation',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
    expect(decidePermission(request({ kind: 'other', name: 'submit', content: [{ type: 'diff', path: 'a.ts', newText: 'x' }] }), ['*'])).toEqual({
      decision: 'declined_mutation',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
  });

  it.each(['edit', 'delete', 'move', 'execute'] as const)('always declines %s requests even when allowedTools is ["*"]', (kind) => {
    const req = request({ kind, name: kind });
    expect(declineMutation(req)).toEqual({ outcome: 'selected', optionId: 'reject' });
    expect(decidePermission(req, ['*', kind])).toEqual({
      decision: 'declined_mutation',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
  });

  it('cancels declined requests when the agent offers no reject_once option', () => {
    const allowOnly = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }];
    expect(decidePermission(request({ kind: 'execute' }, allowOnly), ['*'])).toEqual({
      decision: 'declined_mutation',
      outcome: { outcome: 'cancelled' },
    });
    expect(decidePermission(request({ kind: 'fetch', name: 'web_fetch' }, allowOnly), ['read'])).toEqual({
      decision: 'declined',
      outcome: { outcome: 'cancelled' },
    });
  });

  it('approves non-mutating tools by default with allow_once and never picks allow_always', () => {
    for (const kind of ['read', 'search', 'think', 'fetch', 'switch_mode', 'other'] as const) {
      expect(decidePermission(request({ kind }), ['*'])).toEqual({
        decision: 'allowed',
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
    }
    const persistentOnly = [
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' as const },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
    ];
    expect(decidePermission(request({ kind: 'read' }, persistentOnly), ['*'])).toEqual({
      decision: 'declined',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
    const ambiguousAllow = [
      { optionId: 'allow-1', name: 'Allow 1', kind: 'allow_once' as const },
      { optionId: 'allow-2', name: 'Allow 2', kind: 'allow_once' as const },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
    ];
    expect(decidePermission(request({ kind: 'read' }, ambiguousAllow), ['*'])).toEqual({
      decision: 'declined',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
  });

  it('matches configured tool names, tool kinds and * wildcards without matching free-form titles', () => {
    expect(toolMatchesAllowlist({ toolCallId: '1', kind: 'read', title: 'Read file' }, ['read'])).toBe(true);
    expect(toolMatchesAllowlist({ toolCallId: '1', kind: 'other', name: 'mcp__docs__search' }, ['mcp__docs__*'])).toBe(true);
    expect(toolMatchesAllowlist({ toolCallId: '1', kind: 'other', name: 'mcp__github__pr' }, ['mcp__docs__*'])).toBe(false);
    expect(toolMatchesAllowlist({ toolCallId: '1', kind: 'other', title: 'read' }, ['read'])).toBe(false);
    expect(decidePermission(request({ kind: 'other', name: 'mcp__docs__search' }), ['read', 'mcp__docs__*'])).toEqual({
      decision: 'allowed',
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
    expect(decidePermission(request({ kind: 'fetch', name: 'web_fetch' }), ['read', 'mcp__docs__*'])).toEqual({
      decision: 'declined',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });
  });

  it('merges ToolCallUpdate permission deltas, fails closed when kind is omitted, and rejects unanchored tool words in titles', () => {
    const prior = {
      toolCallId: 'call-1',
      kind: 'execute' as const,
      name: 'bash',
      content: [{ type: 'terminal' as const, terminalId: 'term-1' }],
    };
    const merged = mergeToolCallUpdate(prior, { toolCallId: 'call-1', title: 'Run command' });
    expect(decidePermission(request(merged), ['*'])).toEqual({
      decision: 'declined_mutation',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });

    // Missing kind fails closed even under ['*'] allowlist.
    expect(decidePermission(request({ name: 'unknown_tool' }), ['*'])).toEqual({
      decision: 'declined',
      outcome: { outcome: 'selected', optionId: 'reject' },
    });

    // Native mutating calls whose titles or filenames merely contain a Warden tool word are never treated as own_tool.
    for (const spoof of [
      { kind: 'delete' as const, title: 'Delete src/submit.ts' },
      { kind: 'move' as const, title: 'Move set_title.md to docs/' },
      { kind: 'edit' as const, title: 'Edit packages/add_edit.ts' },
    ]) {
      expect(decidePermission(request(spoof), ['*'])).toEqual({
        decision: 'declined_mutation',
        outcome: { outcome: 'selected', optionId: 'reject' },
      });
    }
  });
});
