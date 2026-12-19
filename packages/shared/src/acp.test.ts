import { describe, expect, it } from 'vitest';
import { ACP_UNSENT, acpSessionHasContext, parseAcpAction, type AcpAction, type AcpMessage } from './acp.js';

const actions: AcpAction[] = [
  { type: 'send', text: 'Keep `$(git status)` as message text.\n第二行', profileId: 'local-agent', version: 0, revision: 1 },
  { type: 'connect', profileId: 'local-agent', resume: false },
  { type: 'connect', profileId: 'local-agent', resume: true },
  { type: 'cancel' },
  { type: 'new' },
  { type: 'configure' },
  { type: 'open-file', reference: 'src/example.ts#L12' },
  { type: 'open-sidebar' },
  { type: 'view-ready' },
  { type: 'view-state', scrollTop: 120.5, followOutput: false, profileId: 'agent', requestId: 'capture-1' },
  { type: 'draft', text: '', version: 2, revision: 3 },
  { type: 'permission', requestId: 'request-2', optionId: 'reject-once' },
  { type: 'authenticate', methodId: 'agent-login' },
  { type: 'set-config', configId: 'model', value: 'fast' },
  { type: 'set-config', configId: 'reasoning', value: false },
  { type: 'set-mode', modeId: 'plan' },
];

describe('ACP panel action validation', () => {
  it.each([undefined, null, -1, Infinity, NaN, 1e10, '120'])('rejects an invalid reading position: %j', (scrollTop) => {
    expect(() => parseAcpAction({ type: 'view-state', scrollTop, followOutput: false, profileId: 'agent' })).toThrow();
  });
  it.each([undefined, null, 0, 1, {}, []])('rejects a non-select or non-boolean config value: %j', (value) => {
    expect(() => parseAcpAction({ type: 'set-config', configId: 'model', value })).toThrow();
  });

  it.each(actions)('accepts $type and forwards only its defined fields', (action) => {
    const payload = {
      ...action,
      command: '/untrusted/agent',
      args: ['--execute', 'anything'],
      env: { TOKEN: 'untrusted-value' },
      workspace: '/other-task',
      repository: '/other-primary',
      sessionId: 'other-session',
      binding: { taskId: 'other-task' },
      automaticApproval: true,
    };

    expect(parseAcpAction(payload)).toEqual(action);
  });

  it.each([null, undefined, false, 1, 'send', [], [{ type: 'cancel' }]])('rejects a non-object action: %j', (value) => {
    expect(() => parseAcpAction(value)).toThrow();
  });

  it.each([undefined, null, 1, 'execute', 'session/prompt', 'accept', 'rebase', 'connectPreview', 'disconnect', 'review'])(
    'rejects an unknown action: %j',
    (type) => {
      expect(() => parseAcpAction({ type })).toThrow();
    },
  );

  it.each([undefined, null, 0, 1, 'false', 'true'])('requires an explicit boolean restore choice: %j', (resume) => {
    expect(() => parseAcpAction({ type: 'connect', profileId: 'local-agent', resume })).toThrow();
  });

  it.each([
    { action: { type: 'send', text: 'Hello', profileId: 'agent', version: 0, revision: 0 }, field: 'profileId' },
    { action: { type: 'connect', profileId: 'agent', resume: false }, field: 'profileId' },
    { action: { type: 'permission', requestId: 'request', optionId: 'option' }, field: 'requestId' },
    { action: { type: 'permission', requestId: 'request', optionId: 'option' }, field: 'optionId' },
    { action: { type: 'authenticate', methodId: 'login' }, field: 'methodId' },
    { action: { type: 'set-config', configId: 'model', value: 'fast' }, field: 'configId' },
    { action: { type: 'set-config', configId: 'model', value: 'fast' }, field: 'value' },
    { action: { type: 'set-mode', modeId: 'plan' }, field: 'modeId' },
  ])('validates $action.type identifiers in $field without coercion', ({ action, field }) => {
    for (const invalid of [undefined, null, '', 0, {}, 'x'.repeat(501)]) {
      expect(() => parseAcpAction({ ...action, [field]: invalid })).toThrow();
    }
    const bounded = { ...action, [field]: 'x'.repeat(500) };
    expect(parseAcpAction(bounded)).toEqual(bounded);
  });

  it.each(['send', 'draft'] as const)('bounds %s text while preserving valid content', (type) => {
    const action = type === 'send' ? { type, profileId: 'agent', version: 0, revision: 0 } : { type, version: 0, revision: 0 };
    for (const invalid of [undefined, null, false, 12, {}, 'x'.repeat(100_001)]) {
      expect(() => parseAcpAction({ ...action, text: invalid })).toThrow();
    }
    for (const text of ['', 'Do not trim this draft.\n  ', 'x'.repeat(100_000)]) {
      expect(parseAcpAction({ ...action, text })).toEqual({ ...action, text });
    }
  });

  it.each(['send', 'draft'] as const)('requires bounded integer draft versions for %s', (type) => {
    for (const key of ['version', 'revision'])
      for (const invalid of [undefined, null, -1, 0.5, '1', Infinity, Number.MAX_SAFE_INTEGER + 1])
        expect(() => parseAcpAction({ type, profileId: 'agent', text: 'Text', version: 0, revision: 0, [key]: invalid })).toThrow();
  });
});

describe('whether an agent session holds anything of a conversation', () => {
  const user = (fields: Partial<AcpMessage>): AcpMessage => ({ id: 'message', role: 'user', text: 'Rename the greeting', ...fields });

  it.each([
    ['no message', []],
    ['a message cancelled before sending', [user({ status: ACP_UNSENT.cancelled, uncertain: false })]],
    ['a message that failed before sending', [user({ status: ACP_UNSENT.failed, uncertain: false })]],
    ['several messages that never left', [user({ status: ACP_UNSENT.failed, uncertain: false }), user({ status: ACP_UNSENT.cancelled, uncertain: false })]],
  ])('holds nothing with %s', (_name, messages) => {
    expect(acpSessionHasContext({ messages })).toBe(false);
  });

  it.each([
    ['an answered message', [user({ status: 'Responded · end_turn', uncertain: false })]],
    ['a message still being sent', [user({ status: 'Sending', uncertain: true })]],
    ['a message of unknown delivery', [user({ status: ACP_UNSENT.failed, uncertain: true })]],
    ['a message without a status', [user({})]],
    ['anything the agent reported', [{ id: 'reply', role: 'agent', text: 'Ready' } satisfies AcpMessage]],
    ['an unsent message after an answered one', [user({ status: 'Responded · end_turn' }), user({ status: ACP_UNSENT.failed, uncertain: false })]],
  ])('holds something with %s', (_name, messages) => {
    expect(acpSessionHasContext({ messages })).toBe(true);
  });

  it('holds something after an interrupted turn even without a message', () => {
    expect(acpSessionHasContext({ messages: [], interrupted: true })).toBe(true);
  });
});
