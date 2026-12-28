import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AcpSession,
  EDIT_INSTRUCTIONS,
  EditAgent,
  EditSession,
  EditToolServer,
  PlanStore,
  ReviewFileWatcher,
  applyEditList,
  buildRevisionPrompt,
  fileEditStore,
  previewEdits,
  previewEditsSettled,
  resolveInRoot,
} from '@warden/engine';
import type { AcpProfile, EditSubmission } from '@warden/engine';
import type { AcpBinding } from '@warden/shared';

const fixtureAgent = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const cleanup: (() => Promise<unknown>)[] = [];
let directory: string;
let primary: string;

const file = (name: string) => path.join(primary, name);
const content = (name: string) => readFile(file(name), 'utf8');

function edits(options: { maxFailures?: number } = {}) {
  const submissions: EditSubmission[] = [];
  const storePath = path.join(directory, 'state', 'edits.json');
  const store = fileEditStore(storePath);
  const create = () =>
    new EditSession({
      root: primary,
      store,
      submitted: (sub) => {
        submissions.push(sub);
      },
      ...options,
    });
  const session = create();
  const call = (name: string, input: unknown, signal = new AbortController().signal) => session.call(name, input, signal);
  return { session, create, call, submissions, storePath };
}

async function connected(session: EditSession, allowedTools: () => readonly string[] = () => ['*']) {
  const tools = await EditToolServer.start(session);
  const wire = path.join(directory, 'agent.wire');
  const binding: AcpBinding = { folder: primary, taskId: 'task', title: 'task', identity: 'edits' };
  const profile: AcpProfile = { id: 'fixture', label: 'Fixture', command: process.execPath, args: [fixtureAgent, wire] };
  const acp = new AcpSession({
    binding,
    validate: async () => {},
    changed: () => {},
    allowedTools,
    tools: { instructions: EDIT_INSTRUCTIONS, mcpServers: [tools.descriptor()], turnStarted: () => session.turnStarted() },
    timeoutMs: 15_000,
  });
  cleanup.push(
    () => acp.close(),
    () => tools.close(),
  );
  await acp.connect(profile);
  const reply = () => acp.lastReply();
  const journal = async () =>
    (await readFile(wire, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { acp, reply, journal };
}

type Block = { text: string } | { tool: string; input: unknown };
type Reply = Block[] | { stop: string; blocks: Block[] } | { status: number };

/** A scripted Messages API: each request receives the next reply as a real event stream. */
async function model(replies: Reply[]) {
  const requests: Anthropic.MessageCreateParams[] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push(JSON.parse(body));
      const reply = replies.shift() ?? [{ text: 'Done.' }];
      if ('status' in reply) {
        response.writeHead(reply.status, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'scripted failure' } }));
      }
      const blocks = Array.isArray(reply) ? reply : reply.blocks;
      const stop = Array.isArray(reply) ? (blocks.some((block) => 'tool' in block) ? 'tool_use' : 'end_turn') : reply.stop;
      const event = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const usage = { input_tokens: 1, output_tokens: 1 };
      event('message_start', {
        message: {
          id: `msg_${requests.length}`,
          type: 'message',
          role: 'assistant',
          model: 'scripted',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      });
      blocks.forEach((block, index) => {
        if ('text' in block) {
          event('content_block_start', { index, content_block: { type: 'text', text: '' } });
          event('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
        } else {
          const json = JSON.stringify(block.input);
          event('content_block_start', { index, content_block: { type: 'tool_use', id: `toolu_${requests.length}_${index}`, name: block.tool, input: {} } });
          // Split the input so the client has to assemble it.
          event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 5) } });
          event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: json.slice(5) } });
        }
        event('content_block_stop', { index });
      });
      event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
      event('message_stop', {});
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  const client = new Anthropic({ apiKey: 'test', baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, maxRetries: 0 });
  return { client, requests };
}

/** The tool results the agent sent back in a request, in order. */
const results = (request: Anthropic.MessageCreateParams) =>
  (request.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[]).map((block) => `${block.is_error ? 'failed: ' : ''}${block.content}`);

beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'warden-edits-test-')));
  primary = path.join(directory, 'primary');
  await mkdir(path.join(primary, 'src'), { recursive: true });
  await writeFile(file('src/a.ts'), 'const a = 1;\nconst b = 2;\n');
  await writeFile(file('src/b.ts'), 'export const b = 1;\n');
});

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  await rm(directory, { recursive: true, force: true });
});

describe('edit tools over ACP (stateless submit)', () => {
  it('saves a submission immediately, supports stateless revision turns and applies edits with zero model calls', async () => {
    const f = edits();
    const { acp, reply, journal } = await connected(f.session);
    await acp.send(
      `mcp ${JSON.stringify([
        ['add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 10;' }],
        ['add_edit', { path: 'src/a.ts', old_text: 'a = 1;\nconst b', new_text: 'x' }],
        ['add_file', { path: 'src/new/c.ts', content: 'export const c = 3;\n' }],
        ['submit', { summary: 'Raise a and add c.' }],
      ])}`,
    );

    expect(f.submissions).toHaveLength(1);
    expect(f.submissions[0]).toMatchObject({ summary: 'Raise a and add c.', records: [{ id: 1 }, { id: 2, kind: 'file' }] });
    // Nothing touches user files on submit.
    expect(await content('src/a.ts')).toBe('const a = 1;\nconst b = 2;\n');
    const output = reply();
    expect(output).toContain('tools: add_edit,add_file,remove_edit,submit');
    expect(output).toContain('add_edit: Current edits:\n#1 src/a.ts: const a = 1;');
    expect(output).toContain('add_edit failed: Error (overlap): This overlaps edit #1.');
    expect(output).toContain('submit: Your edits have been submitted and saved for the user to review.');
    const created = (await journal()).find((message) => message.method === 'session/new');
    expect(created.params).toMatchObject({ cwd: primary, mcpServers: [{ name: 'warden' }], systemPrompt: { content: [{ text: EDIT_INSTRUCTIONS }] } });

    // Stateless revision turn: a brand-new EditSession loads the saved edit list and revises edit #1.
    const revisionSession = f.create();
    const revConn = await connected(revisionSession);
    await revConn.acp.send(
      `mcp ${JSON.stringify([
        ['remove_edit', { id: 1 }],
        ['add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 100;' }],
        ['submit', { summary: 'Raise a further.' }],
      ])}`,
    );
    expect(f.submissions).toHaveLength(2);
    expect(f.submissions[1]!.records.map((row) => row.id)).toEqual([2, 3]);

    // Stateless apply writes atomically with zero model or ACP calls.
    const applied = await applyEditList(primary, revisionSession.snapshot().list);
    expect(applied).toEqual({ ok: true, written: ['src/new/c.ts', 'src/a.ts'] });
    expect(await content('src/a.ts')).toBe('const a = 100;\nconst b = 2;\n');
    expect(await content('src/new/c.ts')).toBe('export const c = 3;\n');
  });

  it("declines the agent's own writes and commands and approves configured tools without interactive prompts", async () => {
    const f = edits();
    let allowed: readonly string[] = ['*'];
    const { acp, reply } = await connected(f.session, () => allowed);
    const ask = async (toolCall: object, options?: object[]) => {
      await acp.send(`ask ${JSON.stringify({ toolCall, options, writeIfAllowed: true })}`);
      return reply();
    };
    expect(await ask({ kind: 'edit', locations: [{ path: file('src/a.ts') }] })).toContain('"optionId":"reject"');
    expect(await ask({ kind: 'execute', rawInput: { command: 'rm -rf .' } })).toContain('"optionId":"reject"');
    expect(await ask({ kind: 'delete' })).toContain('"optionId":"reject"');
    // A mislabelled write still shows itself by its diff.
    expect(await ask({ kind: 'other', content: [{ type: 'diff', path: file('src/a.ts'), oldText: 'a', newText: 'b' }] })).toContain('"optionId":"reject"');
    // Without a one-time rejection to choose, the request is cancelled rather than approved.
    expect(await ask({ kind: 'execute' }, [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }])).toContain('"outcome":"cancelled"');
    await expect(content('agent-wrote.txt')).rejects.toThrow('ENOENT');

    // Warden's own MCP edit tools are always approved once, even when allowedTools is empty.
    allowed = [];
    expect(await ask({ kind: 'edit', title: 'warden: add_edit' })).toContain('"optionId":"allow"');
    expect(await ask({ kind: 'other', name: 'mcp__warden__submit' })).toContain('"optionId":"allow"');
    expect(await ask({ kind: 'fetch', name: 'web_fetch' })).toContain('"optionId":"reject"');

    // Configured tool kinds and names are approved once without user clicks.
    allowed = ['read', 'mcp__docs__*'];
    expect(await ask({ kind: 'read', locations: [{ path: file('src/a.ts') }] })).toContain('"optionId":"allow"');
    expect(await ask({ kind: 'other', name: 'mcp__docs__search' })).toContain('"optionId":"allow"');
    expect(await ask({ kind: 'fetch', name: 'web_fetch' })).toContain('"optionId":"reject"');
  });
});

describe('edit tool relay', () => {
  const launch = (server: ReturnType<EditToolServer['descriptor']>, address = server.args[2]!) =>
    spawn(server.command, [...server.args.slice(0, 2), address], {
      env: { ...process.env, ...Object.fromEntries(server.env.map((row) => [row.name, row.value])) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

  it('reports whether the agent has connected and serves the six tools through the relay', async () => {
    const tools = await EditToolServer.start(edits().session);
    try {
      expect(tools.connected).toBe(false);
      const relay = launch(tools.descriptor());
      const lines: string[] = [];
      relay.stdout.setEncoding('utf8').on('data', (chunk: string) => lines.push(...chunk.split('\n').filter(Boolean)));
      relay.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'test' } } })}\n`,
      );
      relay.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      await vi.waitFor(() => expect(lines.length).toBe(2));
      expect(tools.connected).toBe(true);
      expect(JSON.parse(lines[0]!).result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'warden' } });
      expect(JSON.parse(lines[1]!).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
        'add_edit',
        'add_file',
        'remove_edit',
        'submit',
        'set_title',
        'read_plan',
      ]);
      relay.kill();
      await vi.waitFor(() => expect(tools.connected).toBe(false));
    } finally {
      await tools.close();
    }
  });

  it('says why it could not reach Warden when the listener is gone', async () => {
    const tools = await EditToolServer.start(edits().session);
    const server = tools.descriptor();
    await tools.close();
    const relay = launch(server);
    let stderr = '';
    relay.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const code = await new Promise((resolve) => relay.on('exit', resolve));
    expect(code).toBe(1);
    expect(stderr).toMatch(/^warden edit tools: /);
  });
});

describe('edit agent (stateless turns)', () => {
  it('ends the turn immediately when submit succeeds without an extra model request, and revises statelessly', async () => {
    const f = edits();
    const m = await model([
      [
        { text: 'Looking.' },
        { tool: 'read_file', input: { path: 'src/a.ts' } },
        { tool: 'list_files', input: { path: '.' } },
        { tool: 'search_files', input: { query: 'const b', path: '.' } },
      ],
      [
        { tool: 'add_edit', input: { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 10;' } },
        { tool: 'add_edit', input: { path: 'src/a.ts', old_text: 'a = 1;\nconst b', new_text: 'x' } },
        { tool: 'add_file', input: { path: 'src/new/c.ts', content: 'export const c = 3;\n' } },
      ],
      [{ tool: 'submit', input: { summary: 'Raise a and add c.' } }],
      [
        { tool: 'remove_edit', input: { id: 1 } },
        { tool: 'add_edit', input: { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 100;' } },
        { tool: 'submit', input: { summary: 'Raise a further.' } },
      ],
    ]);
    const text: string[] = [];
    const agent1 = new EditAgent({ client: m.client, model: 'claude-haiku-5-5', root: primary, session: f.session, onText: (delta) => text.push(delta) });
    expect(await agent1.send('Raise a.', new AbortController().signal)).toBe('submitted');
    // Only 3 requests needed: submit completes the turn immediately without a 4th confirmation call.
    expect(m.requests).toHaveLength(3);
    expect(f.submissions).toHaveLength(1);
    expect(await content('src/a.ts')).toBe('const a = 1;\nconst b = 2;\n');
    expect(text).toEqual(['Looking.']);

    expect(m.requests[0]).toMatchObject({
      model: 'claude-haiku-5-5',
      system: EDIT_INSTRUCTIONS,
      stream: true,
      messages: [{ role: 'user', content: 'Raise a.' }],
    });
    expect((m.requests[0]!.tools as Anthropic.Tool[]).map((row) => row.name)).toEqual([
      'read_file',
      'list_files',
      'search_files',
      'add_edit',
      'add_file',
      'remove_edit',
      'submit',
      'set_title',
      'read_plan',
    ]);
    expect(results(m.requests[1]!)).toEqual(['const a = 1;\nconst b = 2;\n', 'src/', 'src/a.ts:2: const b = 2;\nsrc/b.ts:1: export const b = 1;']);
    expect(results(m.requests[2]!)).toEqual([
      'Current edits:\n#1 src/a.ts: const a = 1;',
      'failed: Error (overlap): This overlaps edit #1. Remove #1 first, then add one edit covering both changes.',
      'Current edits:\n#1 src/a.ts: const a = 1;\n#2 src/new/c.ts: (new file)',
    ]);
    await expect(agent1.send('More.', new AbortController().signal)).rejects.toThrow('finished');

    // Fresh stateless revision turn using a brand-new EditSession + EditAgent instance!
    const revisionSession = f.create();
    const revisionPrompt = buildRevisionPrompt({
      originalPrompt: 'Raise a.',
      previousSummary: f.submissions[0]!.summary,
      currentList: f.session.snapshot().list,
      comment: 'Use 100, not 10.',
    });
    expect(revisionPrompt).toContain('[Warden Revision Turn]');
    expect(revisionPrompt).toContain('Their feedback:\nUse 100, not 10.');
    expect(revisionPrompt).toContain('#1 src/a.ts: const a = 1;');

    const agent2 = new EditAgent({ client: m.client, model: 'claude-haiku-5-5', root: primary, session: revisionSession });
    expect(await agent2.send(revisionPrompt, new AbortController().signal)).toBe('submitted');
    expect(m.requests).toHaveLength(4);

    // Apply directly from the persisted edit list with zero further model calls!
    const outcome = await applyEditList(primary, revisionSession.snapshot().list);
    expect(outcome.ok).toBe(true);
    expect(m.requests).toHaveLength(4);
    expect(await content('src/a.ts')).toBe('const a = 100;\nconst b = 2;\n');
    expect(await content('src/new/c.ts')).toBe('export const c = 3;\n');
  });

  it('keeps reading the original file after edits were added', async () => {
    const f = edits();
    const m = await model([
      [{ tool: 'add_edit', input: { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' } }],
      [{ tool: 'read_file', input: { path: 'src/a.ts' } }],
    ]);
    const agent = new EditAgent({ client: m.client, model: 'm', root: primary, session: f.session });
    expect(await agent.send('Go.', new AbortController().signal)).toBe('replied');
    expect(results(m.requests[2]!)).toEqual(['const a = 1;\nconst b = 2;\n']);
  });

  it('reports tool failures to the model and stops on API errors, truncated edits and runaway loops', async () => {
    const f = edits();
    const loop = { tool: 'list_files', input: { path: '.' } };
    const m = await model([
      [
        { tool: 'read_file', input: { path: '../outside' } },
        { tool: 'read_file', input: { path: 'src' } },
        { tool: 'read_file', input: { path: 'missing.ts' } },
        { tool: 'run_command', input: { command: 'rm -rf .' } },
        { tool: 'search_files', input: { query: '', path: '.' } },
      ],
      [{ text: 'ok' }],
      { status: 500 },
      { stop: 'max_tokens', blocks: [{ tool: 'add_file', input: { path: 'n.ts', content: 'partial' } }] },
      { stop: 'refusal', blocks: [] },
      [loop],
      [loop],
      [loop],
    ]);
    const agent = new EditAgent({ client: m.client, model: 'm', root: primary, session: f.session, maxRequests: 2 });
    const send = () => agent.send('Go.', new AbortController().signal);
    await send();
    const failures = results(m.requests[1]!);
    expect(failures.every((row) => row.startsWith('failed: Error'))).toBe(true);
    expect(failures[0]).toContain('outside the project folder');
    expect(failures[2]).toContain('ENOENT');
    expect(failures[3]).toContain('Unknown tool run_command');
    await expect(send()).rejects.toBeInstanceOf(Anthropic.InternalServerError);
    await expect(send()).rejects.toThrow('ran out of output');
    await expect(send()).rejects.toThrow('declined');
    await expect(send()).rejects.toThrow('too many requests');
    expect(f.session.snapshot().list.records).toEqual([]);
    await send();
    expect(m.requests.at(-2)!.messages).toHaveLength(5);
  });
});

describe('edit session and stateless applyEditList', () => {
  it('applies nothing when one edit no longer matches, names it, and succeeds after a stateless repair session', async () => {
    const f = edits();
    await f.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' });
    await f.call('add_edit', { path: 'src/b.ts', old_text: 'b = 1', new_text: 'b = 2' });
    await f.call('add_file', { path: 'c.ts', content: 'c' });
    expect((await f.call('submit', { summary: 's' })).isError).toBe(false);
    // Further calls in the same submitted session are refused.
    expect((await f.call('add_file', { path: 'd.ts', content: '' })).text).toContain('task_finished');

    await writeFile(file('src/a.ts'), 'const a = 5;\nconst b = 2;\n');
    await writeFile(file('c.ts'), 'mine');
    const failedApply = await applyEditList(primary, f.session.snapshot().list);
    expect(failedApply).toEqual({
      ok: false,
      failures: [
        { id: 1, reason: 'its original text is no longer in src/a.ts' },
        { id: 3, reason: 'c.ts now exists' },
      ],
    });
    expect(await content('src/b.ts')).toBe('export const b = 1;\n');
    expect(await content('c.ts')).toBe('mine');

    // A stateless repair session reloads the persisted edit list, repairs #1 and #3, and submits again.
    const repair = f.create();
    const sig = new AbortController().signal;
    await repair.call('remove_edit', { id: 1 }, sig);
    await repair.call('remove_edit', { id: 3 }, sig);
    expect((await repair.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 5;', new_text: 'A' }, sig)).text).toBe(
      'Current edits:\n#2 src/b.ts: b = 1\n#4 src/a.ts: const a = 5;',
    );
    expect((await repair.call('submit', { summary: 'repaired' }, sig)).isError).toBe(false);

    const applied = await applyEditList(primary, repair.snapshot().list);
    expect(applied).toEqual({ ok: true, written: ['src/b.ts', 'src/a.ts'] });
    expect(await content('src/a.ts')).toBe('A\nconst b = 2;\n');
    expect(await content('src/b.ts')).toBe('export const b = 2;\n');
  });

  it('applies edits against the file as it is when the user changed other lines', async () => {
    const f = edits();
    await f.call('add_edit', { path: 'src/a.ts', old_text: 'const b = 2;', new_text: 'const b = 3;' });
    await f.call('submit', { summary: 's' });
    await writeFile(file('src/a.ts'), '// mine\nconst a = 1;\nconst b = 2;\n');
    const applied = await applyEditList(primary, f.session.snapshot().list);
    expect(applied.ok).toBe(true);
    expect(await content('src/a.ts')).toBe('// mine\nconst a = 1;\nconst b = 3;\n');
  });

  it('stops accepting additions after repeated failures until a new turn', async () => {
    const f = edits({ maxFailures: 2 });
    const bad = { path: 'src/a.ts', old_text: 'missing', new_text: 'x' };
    const good = { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' };
    expect((await f.call('add_edit', bad)).text).toContain('no_match');
    expect((await f.call('add_edit', good)).isError).toBe(false);
    await f.call('add_edit', bad);
    await f.call('add_file', { path: 'src/a.ts', content: '' });
    expect((await f.call('add_edit', { ...good, old_text: 'const b = 2;' })).text).toContain('retry_limit');
    f.session.turnStarted();
    expect((await f.call('add_edit', { path: 'src/a.ts', old_text: 'const b = 2;', new_text: 'const b = 20;' })).isError).toBe(false);
  });

  it('keeps the list across sessions and refuses a damaged one', async () => {
    const f = edits();
    await f.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' });
    const reopened = f.create();
    expect((await reopened.call('add_file', { path: 'n.ts', content: '' }, new AbortController().signal)).text).toBe(
      'Current edits:\n#1 src/a.ts: const a = 1;\n#2 n.ts: (new file)',
    );
    await writeFile(path.join(directory, 'state', 'edits.json'), '{"schemaVersion":1,"nextId":1,"records":[{"id":9}]}');
    await expect(f.create().call('remove_edit', { id: 1 }, new AbortController().signal)).rejects.toThrow('invalid');
  });

  it('serializes parallel calls and withdraws an aborted submit before marking the session finished', async () => {
    const f = edits();
    const results = await Promise.all([
      f.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' }),
      f.call('add_edit', { path: 'src/a.ts', old_text: 'a = 1', new_text: 'B' }),
      f.call('add_file', { path: 'n.ts', content: '' }),
    ]);
    expect(results.map((row) => row.isError)).toEqual([false, true, false]);
    expect(results[1]!.text).toContain('overlaps edit #1');

    const controller = new AbortController();
    controller.abort();
    const abortedSubmit = await f.call('submit', { summary: 's' }, controller.signal);
    expect(abortedSubmit.isError).toBe(true);
    expect(abortedSubmit.text).toContain('withdrawn');
    expect((await f.call('remove_edit', { id: 1 })).text).toBe('Current edits:\n#2 n.ts: (new file)');
  });

  it('refuses paths outside the folder, through symlinks and in Git metadata', async () => {
    const f = edits({ maxFailures: 99 });
    const outside = path.join(directory, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'secret.txt'), 'secret');
    await symlink(outside, file('link'));
    for (const target of ['../outside/secret.txt', path.join(outside, 'secret.txt'), 'link/secret.txt', '.git/config', '', '.'])
      expect((await f.call('add_edit', { path: target, old_text: 'secret', new_text: 'x' })).text, target).toContain('invalid_input');
    expect((await f.call('add_file', { path: 'link/new.txt', content: 'x' })).text).toContain('invalid_input');
    expect((await f.call('add_edit', { path: 'src', old_text: 'a', new_text: 'b' })).text).toContain('not a regular file');
    expect((await f.call('submit', { summary: 's' })).text).toContain('nothing_to_submit');
    expect(await readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret');
  });

  it('normalizes agent-assigned titles from set_title and submit and reports edit activity', async () => {
    const titles: string[] = [];
    const activity: unknown[] = [];
    const session = new EditSession({
      root: primary,
      store: fileEditStore(path.join(directory, 'state', 'titled-edits.json')),
      titled: (title) => {
        titles.push(title);
      },
      editActivity: (event) => {
        activity.push(event);
      },
    });
    const signal = new AbortController().signal;
    expect((await session.call('set_title', { title: '   ' }, signal)).text).toContain('invalid_input');
    expect(await session.call('set_title', { title: '  Extract   auth\n middleware  ' }, signal)).toEqual({
      text: 'Task title set to "Extract auth middleware".',
      isError: false,
    });
    await session.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 2;' }, signal);
    await session.call('add_file', { path: 'src/c.ts', content: 'export const c = 3;\n' }, signal);
    await session.call('remove_edit', { id: 2 }, signal);
    const submitted = await session.call('submit', { summary: 'Update a.', title: '  Raise constant a  ' }, signal);
    expect(submitted.isError).toBe(false);
    expect(titles).toEqual(['Extract auth middleware', 'Raise constant a']);
    expect(activity).toEqual([
      { action: 'editing', path: 'src/a.ts', count: 1 },
      { action: 'editing', path: 'src/c.ts', count: 2 },
      { action: 'removed', count: 1 },
    ]);
  });

  it('waits out transient O_TRUNC empty reads during non-conflicting saves while reporting persistent conflicts', async () => {
    await writeFile(file('src/a.ts'), 'Header: v1\nBody: keep\nFooter: v1\n');
    const f = edits();
    await f.call('add_edit', { path: 'src/a.ts', old_text: 'Footer: v1', new_text: 'Footer: v2' });
    const list = f.session.snapshot().list;

    await writeFile(file('src/a.ts'), '');
    setTimeout(() => {
      void writeFile(file('src/a.ts'), 'Header: v2\nBody: keep\nFooter: v1\n');
    }, 10);
    const settledNonConflict = await previewEditsSettled(primary, list, 60);
    expect(settledNonConflict.failures).toEqual([]);
    expect(settledNonConflict.files[0]?.proposed).toBe('Header: v2\nBody: keep\nFooter: v2\n');

    await writeFile(file('src/a.ts'), 'Header: v2\nBody: keep\nFooter: conflict\n');
    const settledConflict = await previewEditsSettled(primary, list, 20);
    expect(settledConflict.failures).toHaveLength(1);
    expect(settledConflict.failures[0]?.id).toBe(1);
  });

  it('reads, creates and updates external warden:plan.md atomically alongside workspace files', async () => {
    const unconfigured = edits();
    expect((await unconfigured.call('read_plan', {})).text).toContain('invalid_input');
    expect((await unconfigured.call('add_file', { path: 'warden:plan.md', content: '# Plan\n' })).text).toContain('invalid_input');

    const plans = new PlanStore(primary, path.join(directory, 'state'));
    const planFile = await plans.ensureFile('main');
    const createPlanSession = (editsName: string) =>
      new EditSession({
        root: primary,
        planFile,
        store: fileEditStore(path.join(directory, 'state', editsName)),
      });

    const firstSession = createPlanSession('plan-1.json');
    const signal = new AbortController().signal;
    const initialRead = await firstSession.call('read_plan', {}, signal);
    expect(initialRead.isError).toBe(false);
    expect(initialRead.text).toContain('No plan exists for this branch yet.');
    expect(
      (await firstSession.call('add_file', { path: 'warden:plan.md', content: '# Rollout\n\n- [ ] Raise constant a\n- [ ] Document change\n' }, signal))
        .isError,
    ).toBe(false);
    expect((await firstSession.call('submit', { summary: 'Create rollout plan' }, signal)).isError).toBe(false);
    expect((await applyEditList(primary, firstSession.snapshot().list, { planFile })).ok).toBe(true);
    expect(await plans.read('main')).toBe('# Rollout\n\n- [ ] Raise constant a\n- [ ] Document change\n');

    const stepSession = createPlanSession('plan-2.json');
    expect((await stepSession.call('read_plan', {}, signal)).text).toContain('- [ ] Raise constant a');
    expect((await stepSession.call('add_file', { path: 'warden:plan.md', content: 'overwrite' }, signal)).text).toContain('file_exists');
    expect(
      (await stepSession.call('add_edit', { path: 'warden:plan.md', old_text: '- [ ] Raise constant a', new_text: '- [x] Raise constant a' }, signal)).isError,
    ).toBe(false);
    expect((await stepSession.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 42;' }, signal)).isError).toBe(false);

    const preview = await previewEdits(primary, stepSession.snapshot().list, { planFile });
    expect(preview.failures).toEqual([]);
    expect(preview.files.find((row) => row.path === 'warden:plan.md')?.absolute).toBe(planFile);

    const planChanged = new Promise<void>((resolve) => {
      const watcher = new ReviewFileWatcher(() => {
        watcher.close();
        resolve();
      }, 20);
      cleanup.push(async () => watcher.close());
      void watcher
        .sync(primary, ['warden:plan.md', 'src/a.ts'], { planFiles: [planFile] })
        .then(() => plans.write('main', '# Rollout\n\n- [ ] Renamed step 1\n- [ ] Document change\n'));
    });
    await planChanged;

    // Atomic all-or-nothing guarantee: because warden:plan.md no longer matches, src/a.ts is NOT written either!
    const failedApply = await applyEditList(primary, stepSession.snapshot().list, { planFile });
    expect(failedApply).toEqual({
      ok: false,
      failures: [{ id: 1, reason: 'its original text is no longer in warden:plan.md' }],
    });
    expect(await content('src/a.ts')).toBe('const a = 1;\nconst b = 2;\n');
  });

  it('blocks case-variant, Windows-alias and intra-workspace symlink .git access and handles ENOTDIR/directory collisions cleanly', async () => {
    await mkdir(path.join(primary, '.git'), { recursive: true });
    await writeFile(path.join(primary, '.git', 'config'), '[core]\ntoken = secret\n');
    await symlink(path.join(primary, '.git'), path.join(primary, 'git-dir-link'));
    await symlink(path.join(primary, '.git', 'config'), path.join(primary, 'git-file-link'));

    const f = edits({ maxFailures: 99 });
    for (const badPath of ['.GIT/config', '.Git/hooks/pre-commit', '.git./config', 'GIT~1/config', 'git-dir-link/config', 'git-file-link']) {
      await expect(resolveInRoot(primary, badPath)).rejects.toThrow(/Git metadata is not available/);
      expect((await f.call('add_edit', { path: badPath, old_text: 'token', new_text: 'x' })).isError).toBe(true);
      expect((await f.call('add_file', { path: badPath, content: 'x' })).isError).toBe(true);
    }

    // EditAgent read_file also refuses leaf symlinks and .GIT case variants.
    const m = await model([
      [
        { tool: 'read_file', input: { path: '.GIT/config' } },
        { tool: 'read_file', input: { path: 'git-dir-link/config' } },
        { tool: 'read_file', input: { path: 'git-file-link' } },
      ],
      [{ text: 'blocked' }],
    ]);
    const agent = new EditAgent({ client: m.client, model: 'claude-haiku-5-5', root: primary, session: f.session });
    await agent.send('Check git', new AbortController().signal);
    const readResults = results(m.requests[1]!);
    expect(readResults.every((r) => r.startsWith('failed: Error'))).toBe(true);

    // ENOTDIR parent-is-file and add_file path-prefix clashes are rejected pre-write; directory/file collisions appearing before apply return EditFailure.
    expect((await f.call('add_file', { path: 'src/a.ts/child.ts', content: 'x' })).text).toContain('invalid_input');
    expect((await f.call('add_edit', { path: 'src/a.ts/child.ts', old_text: 'a', new_text: 'b' })).text).toContain('invalid_input');
    expect((await f.call('add_file', { path: 'fresh/node', content: 'file\n' })).isError).toBe(false);
    expect((await f.call('add_file', { path: 'fresh/node/under.ts', content: 'clash\n' })).text).toContain('invalid_input');
    expect((await f.call('add_file', { path: 'fresh/sub/leaf.ts', content: 'leaf\n' })).isError).toBe(false);
    expect((await f.call('submit', { summary: 'Add fresh/node and fresh/sub/leaf.ts' })).isError).toBe(false);

    // Create a directory at fresh/node and a regular file at fresh/sub while waiting: previewEdits and applyEditList both report EditFailure without throwing.
    await mkdir(path.join(primary, 'fresh', 'node'), { recursive: true });
    await writeFile(path.join(primary, 'fresh', 'sub'), 'blocking file\n');
    const expectedFailures = [
      { id: 1, reason: 'fresh/node now exists' },
      { id: 2, reason: 'cannot access fresh/sub/leaf.ts because a parent path is a file' },
    ];
    const dirCollisionPreview = await previewEdits(primary, f.session.snapshot().list);
    expect(dirCollisionPreview.failures).toEqual(expectedFailures);
    const dirCollisionApply = await applyEditList(primary, f.session.snapshot().list);
    expect(dirCollisionApply).toEqual({ ok: false, failures: expectedFailures });
  });
});
