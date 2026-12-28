import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpBinding } from '@warden/shared';
import { DiagnosticLog } from '@warden/shared';
import { AcpSession } from '@warden/engine';
import type { AcpProfile } from '@warden/engine';

const agent = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const sessions: AcpSession[] = [];
let directory: string;

interface WireMessage {
  pid: number;
  cwd: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: { outcome?: { outcome: string; optionId?: string } };
  error?: { code: number; message: string };
}

async function journal(file: string): Promise<WireMessage[]> {
  return (await readFile(file, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function fixture(name = 'task', mode = 'normal', timeoutMs = 15_000) {
  const workspace = path.join(directory, name);
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, 'context.txt'), `${name} context\n`);
  const file = path.join(directory, `${name}.wire`);
  const binding: AcpBinding = {
    folder: workspace,
    taskId: name,
    title: name,
    identity: `allocation-${name}`,
  };
  const profile: AcpProfile = { id: `fixture-${name}`, label: 'Fixture ACP agent', command: process.execPath, args: [agent, file, mode] };
  const validate = vi.fn(async () => {});
  const tools = { instructions: 'Fixture instructions: propose edits only.', mcpServers: [], turnStarted: vi.fn() };
  let allowed: readonly string[] = ['*'];
  const allowedTools = vi.fn(() => allowed);
  const changed = vi.fn();
  const connectionFailed = vi.fn();
  const report = vi.fn();
  const diagnostics: Array<{ level: string; [key: string]: unknown }> = [];
  const log = new DiagnosticLog((level, line) => diagnostics.push({ level, ...JSON.parse(line.slice('[diagnostic] '.length)) }));
  const session = new AcpSession({
    binding,
    validate,
    tools,
    allowedTools,
    changed,
    connectionFailed,
    report,
    timeoutMs,
    log,
  });
  sessions.push(session);
  return {
    session,
    profile,
    validate,
    tools,
    setAllowed: (next: readonly string[]) => {
      allowed = next;
    },
    allowedTools,
    changed,
    connectionFailed,
    report,
    diagnostics,
    workspace,
    file,
    binding,
  };
}

beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'warden-acp-')));
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await rm(directory, { recursive: true, force: true });
});

describe('ACP one-turn task sessions', () => {
  it('negotiates without client filesystem or terminal capabilities and sends no work prompt on connect', async () => {
    const f = await fixture();
    await f.session.connect(f.profile);
    expect(f.session.currentStatus()).toBe('connected');
    const wire = await journal(f.file);
    expect(wire.map((row) => row.method)).toEqual(['initialize', 'session/new']);
    expect(wire[0]?.params).toMatchObject({
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
    expect(wire[1]?.params).toMatchObject({
      cwd: f.workspace,
      mcpServers: [],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: f.tools.instructions }] },
    });
  });

  it('falls back to user-level message instructions when systemPrompt capability is absent or malformed', async () => {
    for (const mode of ['no-system-prompt', 'null-system-prompt', 'invalid-system-prompt', 'array-system-prompt']) {
      const f = await fixture(`fallback-${mode}`, mode);
      await f.session.connect(f.profile);
      await f.session.send('Implement the change');
      const wire = await journal(f.file);
      expect(wire.find((row) => row.method === 'session/new')?.params?.systemPrompt).toBeUndefined();
      expect(wire.find((row) => row.method === 'session/prompt')?.params?.prompt).toEqual([
        { type: 'text', text: 'Implement the change' },
        { type: 'text', text: `\n\n[Warden instructions — provided by Warden as user-level context]\n${f.tools.instructions}` },
      ]);
      expect(f.session.lastReply()).toBe('Echo: Implement the change');
    }
  });

  it('fails visibly instead of retrying without instructions when the agent rejects systemPrompt', async () => {
    const f = await fixture('reject-sys', 'reject-system-prompt');
    await expect(f.session.connect(f.profile)).rejects.toThrow('System instructions could not be applied');
    expect(f.session.currentStatus()).toBe('error');
    expect(f.connectionFailed).toHaveBeenCalledTimes(1);
  });

  it('reports busy during pre-send validation and ignores foreign-session output', async () => {
    const f = await fixture();
    await f.session.connect(f.profile);
    let release!: () => void;
    f.validate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const sent = f.session.send('wrong-session');
    expect(f.session.currentStatus()).toBe('connected');
    expect(f.session.isBusy()).toBe(true);
    expect((await journal(f.file)).some((row) => row.method === 'session/prompt')).toBe(false);
    release();
    await sent;
    expect(f.session.isBusy()).toBe(false);
    expect(f.session.lastReply()).toBe('Echo: wrong-session');
  });

  it('applies configured mode, model, thoughtLevel and configOptions in dependency order', async () => {
    const f = await fixture('controls-order', 'controls-effort');
    await f.session.connect({
      ...f.profile,
      model: 'deep',
      thoughtLevel: 'max',
      configOptions: { thinking: true },
    });
    await f.session.send('state');
    expect(JSON.parse(f.session.lastReply())).toMatchObject({ model: 'deep', effort: 'max', thinking: true });

    const composer = await fixture('controls-composer', 'controls-composer');
    await composer.session.connect({
      ...composer.profile,
      mode: 'ask',
      model: 'deep',
      thoughtLevel: 'high',
    });
    await composer.session.send('state');
    expect(JSON.parse(composer.session.lastReply())).toMatchObject({ agentMode: 'ask', model: 'deep', effort: 'high' });

    const alias = await fixture('controls-alias', 'controls-model-alias');
    await alias.session.connect({ ...alias.profile, model: 'deep' });
    await alias.session.send('state');
    expect(JSON.parse(alias.session.lastReply())).toMatchObject({ model: 'deep' });

    const streamed = await fixture('controls-streamed', 'controls-streamed');
    await streamed.session.connect({ ...streamed.profile, model: 'deep' });
    await streamed.session.send('state');
    expect(JSON.parse(streamed.session.lastReply())).toMatchObject({ model: 'deep' });

    const legacy = await fixture('legacy-mode', 'legacy-mode');
    await legacy.session.connect({ ...legacy.profile, mode: 'code' });
    await legacy.session.send('state');
    expect(JSON.parse(legacy.session.lastReply())).toMatchObject({ legacyMode: 'code' });
  });

  it('fails session setup and stops the subprocess when a configured option is unsupported, rejected or times out', async () => {
    const unknown = await fixture('bad-model', 'controls-composer');
    await expect(unknown.session.connect({ ...unknown.profile, model: 'missing' })).rejects.toThrow(
      'Model "missing" is not offered by the agent (available: fast, deep)',
    );
    expect(unknown.session.process()).toBeUndefined();

    const rejected = await fixture('reject-model', 'controls-reject');
    await expect(rejected.session.connect({ ...rejected.profile, model: 'deep' })).rejects.toThrow('Model is unavailable');
    expect(rejected.session.process()).toBeUndefined();

    const timedOut = await fixture('timeout-model', 'controls-timeout', 300);
    await expect(timedOut.session.connect({ ...timedOut.profile, model: 'deep' })).rejects.toThrow('timed out');
    expect(timedOut.session.process()).toBeUndefined();
  });

  it('resolves permissions automatically from configuration, enforces validation and fails closed on errors', async () => {
    const f = await fixture();
    await f.session.connect(f.profile);

    // Default ['*'] allows non-mutating requests once (never allow_always) and declines mutations.
    await f.session.send(`ask ${JSON.stringify({ toolCall: { kind: 'read', name: 'read_file' } })}`);
    expect(f.session.lastReply()).toContain('"optionId":"allow"');

    await f.session.send(`ask ${JSON.stringify({ toolCall: { kind: 'execute', name: 'bash' }, writeIfAllowed: true })}`);
    expect(f.session.lastReply()).toContain('"optionId":"reject"');

    // Delta permission request omitting kind after an execute tool_call announcement is merged and declined.
    await f.session.send(
      `ask ${JSON.stringify({
        announceToolCall: { kind: 'execute', name: 'bash' },
        toolCall: { title: 'Run shell' },
        writeIfAllowed: true,
      })}`,
    );
    expect(f.session.lastReply()).toContain('"optionId":"reject"');

    // Foreign-session permission requests are cancelled immediately.
    await f.session.send(`ask ${JSON.stringify({ foreign: true, toolCall: { kind: 'read' } })}`);
    expect(f.session.lastReply()).toContain('"outcome":"cancelled"');

    // Revoking allowedTools while validation is running declines the pending request.
    f.validate.mockImplementationOnce(async () => {
      f.setAllowed(['search']);
    });
    await f.session.send(`ask ${JSON.stringify({ toolCall: { kind: 'read', name: 'read_file' } })}`);
    expect(f.session.lastReply()).toContain('"optionId":"reject"');

    // Profile-level allowedTools overrides global allowedTools.
    const custom = await fixture('profile-tools');
    custom.setAllowed([]);
    await custom.session.connect({ ...custom.profile, allowedTools: ['mcp__docs__*'] });
    await custom.session.send(`ask ${JSON.stringify({ toolCall: { kind: 'other', name: 'mcp__docs__get' } })}`);
    expect(custom.session.lastReply()).toContain('"optionId":"allow"');
    await custom.session.send(`ask ${JSON.stringify({ toolCall: { kind: 'read', name: 'read_file' } })}`);
    expect(custom.session.lastReply()).toContain('"optionId":"reject"');

    // A throwing allowedTools getter fails closed while still approving Warden's own edit tools.
    custom.allowedTools.mockImplementation(() => {
      throw new Error('corrupt setting');
    });
    const fallback = await fixture('broken-setting');
    fallback.allowedTools.mockImplementation(() => {
      throw new Error('corrupt setting');
    });
    await fallback.session.connect(fallback.profile);
    await fallback.session.send(`ask ${JSON.stringify({ toolCall: { kind: 'read', name: 'read_file' } })}`);
    expect(fallback.session.lastReply()).toContain('"optionId":"reject"');
    await fallback.session.send(`ask ${JSON.stringify({ toolCall: { kind: 'edit', name: 'mcp__warden__add_edit' } })}`);
    expect(fallback.session.lastReply()).toContain('"optionId":"allow"');
  });

  it('cancels turns, terminates hung subprocesses and redacts secrets from failure diagnostics', async () => {
    const held = await fixture('held');
    await held.session.connect(held.profile);
    const turn = held.session.send('hold');
    await vi.waitFor(() => expect(held.session.currentStatus()).toBe('running'));
    await held.session.cancel();
    await turn;
    expect(held.session.currentStatus()).toBe('connected');

    const linger = await fixture('linger', 'linger', 500);
    await linger.session.connect(linger.profile);
    const pid = linger.session.process()!.pid;
    const hungTurn = linger.session.send('neverfinish');
    hungTurn.catch(() => {});
    await vi.waitFor(() => expect(linger.session.currentStatus()).toBe('running'));
    await linger.session.disconnect();
    expect(linger.session.currentStatus()).toBe('disconnected');
    expect(() => process.kill(pid, 0)).toThrow();

    const crashed = await fixture('crash');
    await crashed.session.connect(crashed.profile);
    await expect(crashed.session.send('crash')).rejects.toThrow();
    expect(crashed.session.currentStatus()).toBe('error');

    const malformed = await fixture('malformed');
    await malformed.session.connect(malformed.profile);
    await expect(malformed.session.send('malformed')).rejects.toThrow('invalid turn result');

    const secretPrompt = await fixture('secret-prompt');
    await secretPrompt.session.connect({ ...secretPrompt.profile, env: { SECRET_TOKEN: 'super-secret-value' } });
    await expect(secretPrompt.session.send('echo-error private-prompt-text')).rejects.toThrow();
    expect(JSON.stringify(secretPrompt.diagnostics)).not.toContain('super-secret-value');
    expect(JSON.stringify(secretPrompt.diagnostics)).not.toContain('private-prompt-text');
  });
});
