import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drainInProcessCliWorkers, runCli } from '../packages/cli/src/index.js';

const fixtureAgent = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

let tempRoot: string;
let projectDir: string;
let homeDir: string;
let dataDir: string;
let originalXdgData: string | undefined;
const servers: http.Server[] = [];

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'warden-providers-test-'));
  projectDir = path.join(tempRoot, 'project');
  homeDir = path.join(tempRoot, 'home');
  dataDir = path.join(tempRoot, 'xdg-data');
  await mkdir(projectDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  originalXdgData = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataDir;
});

afterEach(async () => {
  await drainInProcessCliWorkers();
  while (servers.length > 0) {
    const srv = servers.pop()!;
    if (srv.listening) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  if (originalXdgData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgData;
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function startServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  servers.push(server);
  return { server, port: (server.address() as AddressInfo).port };
}

async function invokeCli(argv: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdin = new PassThrough();
  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  let stdout = '';
  let stderr = '';
  stdoutStream.setEncoding('utf8');
  stderrStream.setEncoding('utf8');
  stdoutStream.on('data', (chunk) => {
    stdout += chunk;
  });
  stderrStream.on('data', (chunk) => {
    stderr += chunk;
  });
  stdin.end();

  const code = await runCli(argv, {
    stdin,
    stdout: stdoutStream,
    stderr: stderrStream,
    isTTY: false,
    cwd: projectDir,
    homeDir,
    env: { ...process.env, XDG_DATA_HOME: dataDir, NO_COLOR: '1', ...env },
  });
  return { code, stdout, stderr };
}

describe('multi-provider wire APIs (openai-chat, openai-responses, anthropic, and mixed Multi-Run)', () => {
  it('streams openai-chat (/v1/chat/completions), preserves reasoning_content across tool turns, supports comment revision, and rejects truncated tool calls', async () => {
    await writeFile(path.join(projectDir, 'app.ts'), 'export const timeout = 1000;\n');

    const capturedRequests: Array<{
      url: string;
      headers: http.IncomingHttpHeaders;
      body: {
        model: string;
        messages: Array<Record<string, unknown>>;
        tools: Array<{ type: string; function: { name: string } }>;
      };
    }> = [];
    let forceTruncated = false;

    const { port } = await startServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as (typeof capturedRequests)[number]['body'];
        capturedRequests.push({ url: req.url ?? '', headers: req.headers, body });

        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const sse = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);

        if (forceTruncated) {
          sse({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: 'call_trunc', function: { name: 'add_file', arguments: '{"path":"cut.ts","content":"partial"}' } }],
                },
                finish_reason: 'length',
              },
            ],
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        const lastMsg = body.messages.at(-1)!;
        const userText = typeof lastMsg.content === 'string' ? lastMsg.content : '';

        if (lastMsg.role === 'user' && userText.includes('Make it 9000ms')) {
          sse({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_rm', function: { name: 'remove_edit', arguments: '{"id":1}' } },
                    {
                      index: 1,
                      id: 'call_add2',
                      function: {
                        name: 'add_edit',
                        arguments: JSON.stringify({ path: 'app.ts', old_text: '1000', new_text: '9000' }),
                      },
                    },
                    {
                      index: 2,
                      id: 'call_sub2',
                      function: { name: 'submit', arguments: JSON.stringify({ summary: 'Raise timeout to 9000ms' }) },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        if (lastMsg.role === 'user') {
          // Stream reasoning_content + fragmented tool_call JSON across chunks.
          const argsJson = JSON.stringify({ path: 'app.ts' });
          sse({ choices: [{ delta: { reasoning_content: 'Inspecting ' } }] });
          sse({ choices: [{ delta: { reasoning_content: 'app.ts first.' } }] });
          sse({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: 'call_read_1', function: { name: 'read_file', arguments: argsJson.slice(0, 6) } }],
                },
              },
            ],
          });
          sse({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: argsJson.slice(6) } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Second request after read_file tool output: propose edit + set_title + submit.
        sse({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_title', function: { name: 'set_title', arguments: JSON.stringify({ title: 'Increase request timeout' }) } },
                  {
                    index: 1,
                    id: 'call_edit',
                    function: { name: 'add_edit', arguments: JSON.stringify({ path: 'app.ts', old_text: '1000', new_text: '5000' }) },
                  },
                  { index: 2, id: 'call_sub', function: { name: 'submit', arguments: JSON.stringify({ summary: 'Raise timeout to 5000ms' }) } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    const cfgPath = path.join(tempRoot, 'deepseek-config.jsonc');
    await writeFile(
      cfgPath,
      `{
        // OpenAI Chat Completions compatible provider
        "agent": "api",
        "modelProvider": "deepseek",
        "modelProviders": {
          "deepseek": {
            "name": "DeepSeek",
            "wireApi": "openai-chat",
            "baseUrl": "http://127.0.0.1:${port}/v1",
            "apiKey": "sk-deepseek-direct",
            "headers": { "X-Custom-Gateway": "gw-42" },
            "model": "deepseek-reasoner"
          }
        }
      }`,
    );

    const checkRes = await invokeCli(['check', '--json', '--config', cfgPath]);
    expect(checkRes.code).toBe(0);
    expect(JSON.parse(checkRes.stdout)).toMatchObject({
      status: 'ready',
      channel: 'anthropic',
      provider: 'deepseek',
      providerName: 'DeepSeek',
      wireApi: 'openai-chat',
      model: 'deepseek-reasoner',
      hasApiKey: true,
    });

    const run = await invokeCli(['run', '--wait', '--config', cfgPath, 'Increase timeout']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Raise timeout to 5000ms');
    expect(await readFile(path.join(projectDir, 'app.ts'), 'utf8')).toBe('export const timeout = 1000;\n');

    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]!.url).toBe('/v1/chat/completions');
    expect(capturedRequests[0]!.headers.authorization).toBe('Bearer sk-deepseek-direct');
    expect(capturedRequests[0]!.headers['x-custom-gateway']).toBe('gw-42');
    // Thinking models require reasoning_content echoed on assistant tool-call turns!
    const echoedAssistant = capturedRequests[1]!.body.messages.find((m) => m.role === 'assistant');
    expect(echoedAssistant?.reasoning_content).toBe('Inspecting app.ts first.');
    const toolResultMsg = capturedRequests[1]!.body.messages.find((m) => m.role === 'tool');
    expect(toolResultMsg).toMatchObject({ role: 'tool', tool_call_id: 'call_read_1', content: 'export const timeout = 1000;\n' });

    const listed = JSON.parse((await invokeCli(['list', '--json'])).stdout) as {
      tasks: Array<{ id: string; title: string; phase: string }>;
    };
    const taskId = listed.tasks[0]!.id;
    expect(listed.tasks[0]!.title).toBe('Increase request timeout');

    // Stateless comment revision over openai-chat.
    const revised = await invokeCli(['comment', '--wait', '--config', cfgPath, taskId.slice(0, 8), 'Make it 9000ms']);
    expect(revised.code).toBe(0);
    expect(revised.stdout).toContain('Raise timeout to 9000ms');

    const accepted = await invokeCli(['accept', taskId.slice(0, 8)]);
    expect(accepted.code).toBe(0);
    expect(await readFile(path.join(projectDir, 'app.ts'), 'utf8')).toBe('export const timeout = 9000;\n');

    // Truncated tool call (finish_reason === 'length') fails cleanly without applying partial files.
    forceTruncated = true;
    const truncated = await invokeCli(['run', '--wait', '--config', cfgPath, 'Generate huge file']);
    expect(truncated.code).toBe(1);
    expect(truncated.stderr).toContain('ran out of output');
  });

  it('streams openai-responses (/v1/responses), echoes reasoning items and function_call_output, and normalizes anthropic custom proxy /v1 baseUrl', async () => {
    await writeFile(path.join(projectDir, 'index.ts'), 'export const version = 1;\n');

    const responsesRequests: Array<{ url: string; auth?: string; input: unknown[] }> = [];
    const { port: responsesPort } = await startServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as { model: string; instructions: string; input: Array<Record<string, unknown>> };
        responsesRequests.push({ url: req.url ?? '', auth: req.headers.authorization, input: body.input });

        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const sse = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
        const hasToolOutput = body.input.some((item) => item.type === 'function_call_output');

        if (!hasToolOutput) {
          const readArgs = JSON.stringify({ path: 'index.ts' });
          sse({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } });
          sse({
            type: 'response.output_item.added',
            output_index: 1,
            item: { type: 'function_call', id: 'fc_1', call_id: 'call_resp_read', name: 'read_file', arguments: '' },
          });
          sse({ type: 'response.function_call_arguments.delta', output_index: 1, delta: readArgs });
          sse({
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [
                { type: 'reasoning', id: 'rs_1', summary: [] },
                { type: 'function_call', id: 'fc_1', call_id: 'call_resp_read', name: 'read_file', arguments: readArgs },
              ],
            },
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        const addFileArgs = JSON.stringify({ path: 'release.txt', content: 'v2\n' });
        const submitArgs = JSON.stringify({ summary: 'Add release.txt via Responses API' });
        sse({
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [
              { type: 'function_call', id: 'fc_2', call_id: 'call_resp_file', name: 'add_file', arguments: addFileArgs },
              { type: 'function_call', id: 'fc_3', call_id: 'call_resp_sub', name: 'submit', arguments: submitArgs },
            ],
          },
        });
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    const anthropicRequests: Array<{ url: string; auth?: string }> = [];
    const { port: anthropicPort } = await startServer((req, res) => {
      anthropicRequests.push({ url: req.url ?? '', auth: req.headers.authorization });
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        event('message_start', {
          message: {
            id: 'msg_proxy_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        });
        const calls = [
          { name: 'add_edit', input: { path: 'index.ts', old_text: '1', new_text: '2' } },
          { name: 'submit', input: { summary: 'Bump version via Anthropic proxy' } },
        ];
        calls.forEach((call, idx) => {
          event('content_block_start', { index: idx, content_block: { type: 'tool_use', id: `toolu_p_${idx}`, name: call.name, input: {} } });
          event('content_block_delta', { index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } });
          event('content_block_stop', { index: idx });
        });
        event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } });
        event('message_stop', {});
        res.end();
      });
    });

    const cfgPath = path.join(tempRoot, 'multi-wire-config.jsonc');
    await writeFile(
      cfgPath,
      JSON.stringify({
        agent: 'openai',
        modelProviders: {
          openai: {
            baseUrl: `http://127.0.0.1:${responsesPort}/v1`,
            model: 'gpt-5.4',
          },
          'claude-proxy': {
            name: 'Claude Proxy',
            wireApi: 'anthropic',
            // Trailing /v1 must normalize cleanly so @anthropic-ai/sdk requests /v1/messages rather than /v1/v1/messages.
            baseUrl: `http://127.0.0.1:${anthropicPort}/v1`,
            apiKey: 'sk-ant-proxy-key',
            model: 'claude-sonnet-4-6',
          },
        },
      }),
    );

    const respRun = await invokeCli(['run', '--wait', '--config', cfgPath, 'Create release.txt'], {
      OPENAI_API_KEY: 'sk-openai-env-token',
    });
    expect(respRun.code).toBe(0);
    expect(respRun.stdout).toContain('Add release.txt via Responses API');
    expect(responsesRequests).toHaveLength(2);
    expect(responsesRequests[0]!.url).toBe('/v1/responses');
    expect(responsesRequests[0]!.auth).toBe('Bearer sk-openai-env-token');
    expect(responsesRequests[1]!.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'reasoning', id: 'rs_1' }),
        expect.objectContaining({ type: 'function_call', call_id: 'call_resp_read', name: 'read_file' }),
        expect.objectContaining({ type: 'function_call_output', call_id: 'call_resp_read', output: 'export const version = 1;\n' }),
      ]),
    );

    // Override provider on the command line via --provider claude-proxy!
    const proxyRun = await invokeCli(['run', '--wait', '--config', cfgPath, '--provider', 'claude-proxy', 'Bump version']);
    expect(proxyRun.code).toBe(0);
    expect(proxyRun.stdout).toContain('Bump version via Anthropic proxy');
    expect(anthropicRequests).toEqual([{ url: '/v1/messages', auth: 'Bearer sk-ant-proxy-key' }]);
  });

  it('runs heterogeneous providers (openai-chat + openai-responses + ACP subprocess) side-by-side in a single Multi-Run task', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');
    const journalPath = path.join(tempRoot, 'acp-multi.jsonl');

    const { port } = await startServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'ds_1',
                        type: 'function',
                        function: {
                          name: 'add_edit',
                          arguments: JSON.stringify({ path: 'README.md', old_text: 'Baseline', new_text: 'From DeepSeek' }),
                        },
                      },
                      {
                        id: 'ds_2',
                        type: 'function',
                        function: { name: 'submit', arguments: JSON.stringify({ summary: 'DeepSeek proposal' }) },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        if (req.url === '/v1/responses') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'completed',
              output: [
                {
                  type: 'function_call',
                  id: 'fc_gpt_1',
                  call_id: 'gpt_1',
                  name: 'add_edit',
                  arguments: JSON.stringify({ path: 'README.md', old_text: 'Baseline', new_text: 'From OpenAI Responses' }),
                },
                {
                  type: 'function_call',
                  id: 'fc_gpt_2',
                  call_id: 'gpt_2',
                  name: 'submit',
                  arguments: JSON.stringify({ summary: 'OpenAI Responses proposal' }),
                },
              ],
            }),
          );
          return;
        }

        res.writeHead(404).end();
      });
    });

    const multiCfg = path.join(tempRoot, 'heterogeneous-multi.jsonc');
    await writeFile(
      multiCfg,
      JSON.stringify({
        agent: 'acp',
        modelProviders: {
          openai: {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'sk-local-openai',
            model: 'gpt-5.4',
          },
          deepseek: {
            name: 'DeepSeek',
            wireApi: 'openai-chat',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'sk-local-deepseek',
            model: 'deepseek-chat',
          },
        },
        acpAgents: {
          fixture: {
            label: 'Fixture ACP',
            command: process.execPath,
            args: [fixtureAgent, journalPath, 'workbench'],
          },
        },
        multiRunAgents: [
          { provider: 'deepseek', label: 'DeepSeek' },
          { provider: 'openai', model: 'gpt-5.4-mini', label: 'GPT' },
          { agent: 'fixture', label: 'Local ACP', prompt: 'VARIANT_MINIMAL' },
        ],
      }),
    );

    const started = await invokeCli(['run', '--multi', '--wait', '--json', '--config', multiCfg, 'Multi-run greeting']);
    expect(started.code).toBe(0);
    const parsed = JSON.parse(started.stdout) as {
      taskId: string;
      phase: string;
      candidates: Array<{ runId: string; label: string; agentLabel: string; phase: string; summary?: string }>;
    };
    expect(parsed.phase).toBe('review');
    expect(parsed.candidates.map((c) => [c.label, c.agentLabel, c.phase, c.summary])).toEqual([
      ['DeepSeek', 'DeepSeek · deepseek-chat', 'review', 'DeepSeek proposal'],
      ['GPT', 'OpenAI · gpt-5.4-mini', 'review', 'OpenAI Responses proposal'],
      ['Local ACP', 'Fixture ACP', 'review', 'Minimal 1-line greeting'],
    ]);

    // Accept the OpenAI Responses candidate and verify only its edit reaches README.md.
    const accepted = await invokeCli(['accept', parsed.taskId.slice(0, 8), '--run', 'GPT']);
    expect(accepted.code).toBe(0);
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('From OpenAI Responses\n');
  });
});
