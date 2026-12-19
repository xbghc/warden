import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AcpMessage, AcpModel } from '@warden/shared';
import { AcpApp } from './acp';

const model = (messages: AcpMessage[], canLoad: boolean): AcpModel => ({
  panelId: 'panel',
  record: {
    schemaVersion: 1,
    id: 'conversation',
    binding: { repository: '/projects/orders', taskId: 'task', title: 'Task', identity: 'identity' },
    profileId: 'agent',
    sessionId: 'agent-session',
    canLoad,
    messages,
    updatedAt: '2026-12-19T00:00:00Z',
  },
  profiles: [{ id: 'agent', label: 'Agent' }],
  defaultProfileId: 'agent',
  status: 'disconnected',
  sending: false,
  permissions: [],
  authMethods: [],
  draft: 'Rename the greeting',
  draftVersion: 0,
  draftRevision: 0,
  draftChanges: [],
});
const render = (messages: AcpMessage[], canLoad = false) => renderToStaticMarkup(<AcpApp model={model(messages, canLoad)} send={() => {}} />);
const unsupported = 'This agent does not advertise session restoration';
// The button's class list also contains the word, so match the attribute itself.
const reconnectEnabled = /<button(?![^>]*\sdisabled="")[^>]*>Reconnect/;
const reconnectDisabled = /<button[^>]*\sdisabled=""[^>]*>Reconnect/;
const answered: AcpMessage = { id: 'user-1', role: 'user', text: 'Rename the greeting', status: 'Responded · end_turn' };

describe('Task Chat for a disconnected conversation', () => {
  it.each<[string, AcpMessage[]]>([
    ['no message', []],
    ['only a message that was not sent', [{ ...answered, status: 'Not sent', uncertain: false }]],
  ])('lets a conversation with %s reconnect on an agent that cannot load', (_name, messages) => {
    const html = render(messages);
    expect(html).not.toContain(unsupported);
    expect(html).toContain('Sending a message or reopening this chat reconnects it.');
    expect(html).toMatch(reconnectEnabled);
  });

  it('blocks a conversation with history on an agent that cannot load, and not on one that can', () => {
    const blocked = render([answered]);
    expect(blocked).toContain(unsupported);
    expect(blocked).toMatch(reconnectDisabled);
    const loadable = render([answered], true);
    expect(loadable).not.toContain(unsupported);
    expect(loadable).toMatch(reconnectEnabled);
  });

  // The turn may have been interrupted after an accepted submission was written, so the notice
  // must not say what happened to the edit list or to the user's files.
  it('reports an interrupted turn without claiming what was or was not applied', () => {
    const base = model([answered], true);
    const html = renderToStaticMarkup(<AcpApp model={{ ...base, record: { ...base.record, interrupted: true } }} send={() => {}} />);
    const notice = /<p class="notice">(The previous turn was interrupted[^<]*)<\/p>/.exec(html)?.[1];
    expect(notice).toBeDefined();
    expect(notice).not.toMatch(/appl|edit list|file/i);
  });
});
