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
  fileEditStore,
  previewEdits,
  previewEditsSettled,
} from '@warden/engine';
import type { AcpProfile, EditSubmission, EditVerdict } from '@warden/engine';
import type { AcpBinding } from '@warden/shared';

const fixtureAgent = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const cleanup: (() => Promise<unknown>)[] = [];
let directory: string;
let primary: string;

const file = (name: string) => path.join(primary, name);
const content = (name: string) => readFile(file(name), 'utf8');

/** A reviewer the test answers by hand, like the user would. */
function reviewer() {
  const waiting: { submission: EditSubmission; signal: AbortSignal; decide(verdict: EditVerdict): void }[] = [];
  const review = (submission: EditSubmission, signal: AbortSignal) =>
    new Promise<EditVerdict>((decide, reject) => {
      waiting.push({ submission, signal, decide });
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  const next = () => vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0), { timeout: 10_000 }).then(() => waiting.shift()!);
  return { review, next };
}

function edits(options: { maxFailures?: number; stale?: (failures: readonly { id: number; reason: string }[]) => void } = {}) {
  const user = reviewer();
  const applied = vi.fn();
  const store = fileEditStore(path.join(directory, 'state', 'edits.json'));
  const create = () => new EditSession({ root: primary, store, review: user.review, applied, ...options });
  const session = create();
  const call = (name: string, input: unknown, signal = new AbortController().signal) => session.call(name, input, signal);
  return { session, create, call, user, applied };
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

describe('edit tools over ACP', () => {
  it("serves the tools to the agent, returns the user's feedback and applies an accepted submission", async () => {
    const f = edits();
    const { acp, reply, journal } = await connected(f.session);
    const turn = acp.send(
      `mcp ${JSON.stringify([
        ['add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 10;' }],
        ['add_edit', { path: 'src/a.ts', old_text: 'a = 1;\nconst b', new_text: 'x' }],
        ['add_file', { path: 'src/new/c.ts', content: 'export const c = 3;\n' }],
        ['submit', { summary: 'Raise a and add c.' }],
        ['remove_edit', { id: 1 }],
        ['add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 100;' }],
        ['submit', { summary: 'Raise a further.' }],
      ])}`,
    );
    const first = await f.user.next();
    expect(first.submission).toMatchObject({ summary: 'Raise a and add c.', records: [{ id: 1 }, { id: 2, kind: 'file' }] });
    // Nothing reaches the user's files, and the agent's turn stays open, while the user decides.
    expect(await content('src/a.ts')).toBe('const a = 1;\nconst b = 2;\n');
    expect(acp.currentStatus()).toBe('running');
    first.decide({ decision: 'reject', comment: 'Use 100, not 10.' });
    const second = await f.user.next();
    expect(second.submission.records.map((row) => row.id)).toEqual([2, 3]);
    second.decide({ decision: 'accept' });
    await turn;
    expect(await content('src/a.ts')).toBe('const a = 100;\nconst b = 2;\n');
    expect(await content('src/new/c.ts')).toBe('export const c = 3;\n');
    expect(f.applied).toHaveBeenCalledTimes(1);
    expect(f.session.snapshot()).toMatchObject({ finished: true, pending: undefined, list: { records: [] } });
    const output = reply();
    expect(output).toContain('tools: add_edit,add_file,remove_edit,submit');
    expect(output).toContain('add_edit: Current edits:\n#1 src/a.ts: const a = 1;');
    expect(output).toContain('add_edit failed: Error (overlap): This overlaps edit #1.');
    expect(output).toContain('Their feedback:\nUse 100, not 10.');
    expect(output).toContain('submit: The user accepted the edits');
    const created = (await journal()).find((message) => message.method === 'session/new');
    expect(created.params).toMatchObject({ cwd: primary, mcpServers: [{ name: 'warden' }], systemPrompt: { content: [{ text: EDIT_INSTRUCTIONS }] } });
  });

  it('withdraws a pending submission when the agent process goes away', async () => {
    const f = edits();
    const { acp } = await connected(f.session);
    const turn = acp.send(
      `mcp ${JSON.stringify([
        ['add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' }],
        ['submit', { summary: 's' }],
      ])}`,
    );
    turn.catch(() => {});
    const pending = await f.user.next();
    await acp.close();
    await vi.waitFor(() => expect(pending.signal.aborted).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(f.session.snapshot().pending).toBeUndefined());
    expect(await content('src/a.ts')).toBe('const a = 1;\nconst b = 2;\n');
    // The list survives for the next session.
    expect(f.session.snapshot().list.records).toHaveLength(1);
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

    // Warden's own four MCP edit tools are always approved once, even when allowedTools is empty.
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

  it('reports whether the agent has connected and serves the five tools through the relay', async () => {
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
    // A session resumed by an agent that kept the previous window's server entry reaches a closed listener.
    await tools.close();
    const relay = launch(server);
    let stderr = '';
    relay.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const code = await new Promise((resolve) => relay.on('exit', resolve));
    expect(code).toBe(1);
    expect(stderr).toMatch(/^warden edit tools: /);
  });
});

describe('edit agent', () => {
  it("lets the model read and propose, returns the user's feedback and applies an accepted submission", async () => {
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
      ],
      [{ tool: 'submit', input: { summary: 'Raise a further.' } }],
    ]);
    const text: string[] = [];
    const agent = new EditAgent({ client: m.client, model: 'claude-haiku-5-5', root: primary, session: f.session, onText: (delta) => text.push(delta) });
    const turn = agent.send('Raise a.', new AbortController().signal);
    const first = await f.user.next();
    expect(first.submission).toMatchObject({ summary: 'Raise a and add c.', records: [{ id: 1 }, { id: 2, kind: 'file' }] });
    // Nothing reaches the user's files while the user decides.
    expect(await content('src/a.ts')).toBe('const a = 1;\nconst b = 2;\n');
    first.decide({ decision: 'reject', comment: 'Use 100, not 10.' });
    const second = await f.user.next();
    expect(second.submission.records.map((row) => row.id)).toEqual([2, 3]);
    second.decide({ decision: 'accept' });
    // Acceptance ends the task without another model request.
    expect(await turn).toBe('applied');
    expect(m.requests).toHaveLength(5);
    expect(await content('src/a.ts')).toBe('const a = 100;\nconst b = 2;\n');
    expect(await content('src/new/c.ts')).toBe('export const c = 3;\n');
    expect(f.applied).toHaveBeenCalledTimes(1);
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
    expect(results(m.requests[3]!)[0]).toContain('Their feedback:\nUse 100, not 10.');
    await expect(agent.send('More.', new AbortController().signal)).rejects.toThrow('finished');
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

  it('withdraws a pending submission when the user stops the turn, and keeps the conversation usable', async () => {
    const f = edits();
    const m = await model([
      [
        { tool: 'add_edit', input: { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' } },
        { tool: 'submit', input: { summary: 's' } },
      ],
      [{ text: 'Still here.' }],
    ]);
    const agent = new EditAgent({ client: m.client, model: 'm', root: primary, session: f.session });
    const stop = new AbortController();
    const turn = agent.send('Go.', stop.signal);
    turn.catch(() => {});
    const pending = await f.user.next();
    stop.abort();
    await expect(turn).rejects.toThrow('Stopped.');
    expect(pending.signal.aborted).toBe(true);
    expect(f.session.snapshot()).toMatchObject({ pending: undefined, finished: false, list: { records: [{ id: 1 }] } });
    expect(await content('src/a.ts')).toBe('const a = 1;\nconst b = 2;\n');
    // The stopped turn left no half-finished tool exchange behind.
    expect(await agent.send('Again.', new AbortController().signal)).toBe('replied');
    expect(m.requests[1]!.messages).toEqual([{ role: 'user', content: 'Again.' }]);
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
    // Each failed turn was dropped: the next request carries the one completed exchange and the new message.
    await send();
    expect(m.requests.at(-2)!.messages).toHaveLength(5);
  });
});

describe('edit session', () => {
  it('applies nothing when one edit no longer matches, and names it', async () => {
    const f = edits();
    await f.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' });
    await f.call('add_edit', { path: 'src/b.ts', old_text: 'b = 1', new_text: 'b = 2' });
    await f.call('add_file', { path: 'c.ts', content: 'c' });
    const submitted = f.call('submit', { summary: 's' });
    const pending = await f.user.next();
    await writeFile(file('src/a.ts'), 'const a = 5;\nconst b = 2;\n');
    await writeFile(file('c.ts'), 'mine');
    pending.decide({ decision: 'accept' });
    const result = await submitted;
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Nothing was applied.');
    expect(result.text).toContain('Edit #1 cannot be applied: its original text is no longer in src/a.ts.');
    expect(result.text).toContain('Edit #3 cannot be applied: c.ts now exists.');
    expect(result.text).not.toContain('Edit #2 cannot');
    expect(await content('src/b.ts')).toBe('export const b = 1;\n');
    expect(await content('c.ts')).toBe('mine');
    expect(f.applied).not.toHaveBeenCalled();
    // The agent repairs the list and the second submission goes through.
    await f.call('remove_edit', { id: 1 });
    await f.call('remove_edit', { id: 3 });
    expect((await f.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 5;', new_text: 'A' })).text).toBe(
      'Current edits:\n#2 src/b.ts: b = 1\n#4 src/a.ts: const a = 5;',
    );
    const again = f.call('submit', { summary: 's' });
    (await f.user.next()).decide({ decision: 'accept' });
    expect((await again).isError).toBe(false);
    expect(await content('src/a.ts')).toBe('A\nconst b = 2;\n');
    expect(await content('src/b.ts')).toBe('export const b = 2;\n');
    expect((await f.call('add_file', { path: 'd.ts', content: '' })).text).toContain('task_finished');
  });

  it('returns stale failures proactively when a waiting submission is invalidated on disk', async () => {
    const staleHook = vi.fn();
    const f = edits({ stale: staleHook });
    await f.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 10;' });
    const submitted = f.call('submit', { summary: 'proactive stale check' });
    const pending = await f.user.next();

    const fired = new Promise<void>((resolve) => {
      const watcher = new ReviewFileWatcher(() => {
        watcher.close();
        resolve();
      }, 20);
      cleanup.push(async () => watcher.close());
      void watcher.sync(primary, ['src/a.ts']).then(() => writeFile(file('src/a.ts'), 'const a = 99;\nconst b = 2;\n'));
    });
    await fired;

    pending.decide({
      decision: 'stale',
      failures: [{ id: 1, reason: 'its original text is no longer in src/a.ts' }],
      comment: 'Keep const naming consistent.',
    });
    const result = await submitted;
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Edit #1 cannot be applied: its original text is no longer in src/a.ts.');
    expect(result.text).toContain('Their feedback:\nKeep const naming consistent.');
    expect(staleHook).toHaveBeenCalledWith([{ id: 1, reason: 'its original text is no longer in src/a.ts' }]);
    expect(f.applied).not.toHaveBeenCalled();
  });

  it('applies edits against the file as it is when the user changed other lines', async () => {
    const f = edits();
    await f.call('add_edit', { path: 'src/a.ts', old_text: 'const b = 2;', new_text: 'const b = 3;' });
    const submitted = f.call('submit', { summary: 's' });
    const pending = await f.user.next();
    await writeFile(file('src/a.ts'), '// mine\nconst a = 1;\nconst b = 2;\n');
    pending.decide({ decision: 'accept' });
    expect((await submitted).isError).toBe(false);
    expect(await content('src/a.ts')).toBe('// mine\nconst a = 1;\nconst b = 3;\n');
  });

  it('stops accepting additions after repeated failures until user feedback or a new turn', async () => {
    const f = edits({ maxFailures: 2 });
    const bad = { path: 'src/a.ts', old_text: 'missing', new_text: 'x' };
    const good = { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' };
    expect((await f.call('add_edit', bad)).text).toContain('no_match');
    expect((await f.call('add_edit', good)).isError).toBe(false);
    // A success resets the count, so only consecutive failures reach the limit.
    await f.call('add_edit', bad);
    await f.call('add_file', { path: 'src/a.ts', content: '' });
    expect((await f.call('add_edit', { ...good, old_text: 'const b = 2;' })).text).toContain('retry_limit');
    // Rejection feedback inside the same turn resets the consecutive failure counter.
    const submitted = f.call('submit', { summary: 's' });
    (await f.user.next()).decide({ decision: 'reject', comment: 'Also update b.' });
    await submitted;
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

  it('serializes parallel calls and rejects changes while a submission is pending', async () => {
    const f = edits();
    const results = await Promise.all([
      f.call('add_edit', { path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'A' }),
      f.call('add_edit', { path: 'src/a.ts', old_text: 'a = 1', new_text: 'B' }),
      f.call('add_file', { path: 'n.ts', content: '' }),
    ]);
    expect(results.map((row) => row.isError)).toEqual([false, true, false]);
    expect(results[1]!.text).toContain('overlaps edit #1');
    const controller = new AbortController();
    const submitted = f.call('submit', { summary: 's' }, controller.signal);
    await f.user.next();
    expect((await f.call('remove_edit', { id: 1 })).text).toContain('pending_review');
    expect((await f.call('submit', { summary: 'again' })).text).toContain('pending_review');
    // The agent cancelling its call withdraws the submission and keeps the list.
    controller.abort();
    expect((await submitted).text).toContain('withdrawn');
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
    const user = reviewer();
    const session = new EditSession({
      root: primary,
      store: fileEditStore(path.join(directory, 'state', 'titled-edits.json')),
      review: user.review,
      applied: () => {},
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
    const submitted = session.call('submit', { summary: 'Update a.', title: '  Raise constant a  ' }, signal);
    (await user.next()).decide({ decision: 'accept' });
    expect((await submitted).isError).toBe(false);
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

    // Simulate O_TRUNC truncating the target file right before background reconciliation reads it,
    // followed a few milliseconds later by the completed non-conflicting write.
    await writeFile(file('src/a.ts'), '');
    setTimeout(() => {
      void writeFile(file('src/a.ts'), 'Header: v2\nBody: keep\nFooter: v1\n');
    }, 10);
    const settledNonConflict = await previewEditsSettled(primary, list, 60);
    expect(settledNonConflict.failures).toEqual([]);
    expect(settledNonConflict.files[0]?.proposed).toBe('Header: v2\nBody: keep\nFooter: v2\n');

    // A genuine conflicting change still reports the unmatched edit after settling.
    await writeFile(file('src/a.ts'), 'Header: v2\nBody: keep\nFooter: conflict\n');
    const settledConflict = await previewEditsSettled(primary, list, 20);
    expect(settledConflict.failures).toHaveLength(1);
    expect(settledConflict.failures[0]?.id).toBe(1);
  });

  it('reads, creates and updates external warden:plan.md atomically alongside workspace files', async () => {
    // Sessions without planFile reject plan operations cleanly.
    const unconfigured = edits();
    expect((await unconfigured.call('read_plan', {})).text).toContain('invalid_input');
    expect((await unconfigured.call('add_file', { path: 'warden:plan.md', content: '# Plan\n' })).text).toContain('invalid_input');

    const plans = new PlanStore(primary, path.join(directory, 'state'));
    const planFile = await plans.ensureFile('main');
    const user = reviewer();
    const applied = vi.fn();
    const createPlanSession = (editsName: string) =>
      new EditSession({
        root: primary,
        planFile,
        store: fileEditStore(path.join(directory, 'state', editsName)),
        review: user.review,
        applied,
      });

    // Even after ensureFile creates an empty 0-byte placeholder on disk, read_plan reports no plan and add_file works.
    const firstSession = createPlanSession('plan-1.json');
    const signal = new AbortController().signal;
    const initialRead = await firstSession.call('read_plan', {}, signal);
    expect(initialRead.isError).toBe(false);
    expect(initialRead.text).toContain('No plan exists for this branch yet.');
    expect(
      (await firstSession.call('add_file', { path: 'warden:plan.md', content: '# Rollout\n\n- [ ] Raise constant a\n- [ ] Document change\n' }, signal))
        .isError,
    ).toBe(false);
    const createTurn = firstSession.call('submit', { summary: 'Create rollout plan' }, signal);
    (await user.next()).decide({ decision: 'accept' });
    expect((await createTurn).isError).toBe(false);
    expect(await plans.read('main')).toBe('# Rollout\n\n- [ ] Raise constant a\n- [ ] Document change\n');

    // Second task reads the saved plan, updates both src/a.ts and warden:plan.md, and watches external planFile saves.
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

    // ReviewFileWatcher watches the external plan directory and fires when planFile changes on disk.
    const stepTurn = stepSession.call('submit', { summary: 'Implement step 1 and check off plan' }, signal);
    const pending = await user.next();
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
    pending.decide({ decision: 'accept' });
    const failedApply = await stepTurn;
    expect(failedApply.isError).toBe(true);
    expect(failedApply.text).toContain('Edit #1 cannot be applied');
    expect(await content('src/a.ts')).toBe('const a = 1;\nconst b = 2;\n');

    // Repair edit #1 against the updated external plan and accept cleanly.
    await stepSession.call('remove_edit', { id: 1 }, signal);
    await stepSession.call('add_edit', { path: 'warden:plan.md', old_text: '- [ ] Renamed step 1', new_text: '- [x] Renamed step 1' }, signal);
    const repairedTurn = stepSession.call('submit', { summary: 'Repaired step 1' }, signal);
    (await user.next()).decide({ decision: 'accept' });
    expect((await repairedTurn).isError).toBe(false);
    expect(await content('src/a.ts')).toBe('const a = 42;\nconst b = 2;\n');
    expect(await plans.read('main')).toBe('# Rollout\n\n- [x] Renamed step 1\n- [ ] Document change\n');
  });
});
