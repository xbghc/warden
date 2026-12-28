import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { McpServerStdio } from '@agentclientprotocol/sdk';
import { DiagnosticLog, diagnosticError } from '@warden/shared';
import { EDIT_TOOL_SPECS, type EditSession } from './session.js';

const MAX_LINE = 8 * 1024 * 1024;
/** The agent starts this as its stdio MCP server; it only relays bytes to the extension host. */
const BRIDGE =
  "const s=require('net').connect(process.argv[1]);process.stdin.pipe(s);s.pipe(process.stdout);" +
  // The agent shows or logs its MCP server's stderr; say why the relay could not reach Warden.
  "s.on('error',e=>{process.stderr.write('warden edit tools: '+e.message+'\\n');process.exit(1)});s.on('close',()=>process.exit(0));";

const TOOLS = EDIT_TOOL_SPECS.map(({ name, description, properties, required }) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required },
}));

type Message = { id?: string | number; method?: string; params?: Record<string, unknown> };

/**
 * Serves one task's edit tools to its agent as an MCP server. ACP agents take MCP servers as
 * commands to launch, so the listener is a private local socket reached through a relay process.
 */
export class EditToolServer {
  private readonly sockets = new Set<net.Socket>();

  private constructor(
    private readonly session: EditSession,
    private readonly server: net.Server,
    private readonly address: string,
    private readonly directory: string | undefined,
    private readonly log: DiagnosticLog,
  ) {
    server.on('connection', (socket) => this.serve(socket));
  }

  static async start(session: EditSession, log = new DiagnosticLog()): Promise<EditToolServer> {
    // A Windows pipe is reachable by name alone, so the name is the secret. Elsewhere the
    // socket sits in a directory only this user can enter.
    const directory = process.platform === 'win32' ? undefined : await mkdtemp(path.join(os.tmpdir(), 'warden-edits-'));
    const address = directory ? path.join(directory, 'tools.sock') : `\\\\.\\pipe\\warden-edits-${randomBytes(16).toString('hex')}`;
    const server = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(address, resolve);
      });
    } catch (error) {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    const child = log.child({ component: 'edits.mcp' });
    child.write('debug', 'edits.mcp.listening', {});
    return new EditToolServer(session, server, address, directory, child);
  }

  /** The `mcpServers` entry for `session/new` and `session/load`. */
  descriptor(): McpServerStdio {
    return { name: 'warden', command: process.execPath, args: ['-e', BRIDGE, this.address], env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] };
  }

  /** Whether the agent's relay is connected now. An agent without it cannot propose anything. */
  get connected() {
    return this.sockets.size > 0;
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await this.session.drain();
    if (this.directory) await rm(this.directory, { recursive: true, force: true });
  }

  private serve(socket: net.Socket) {
    this.sockets.add(socket);
    this.log.write('info', 'edits.mcp.connected', { connections: this.sockets.size });
    const calls = new Map<string | number, AbortController>();
    let buffer = '';
    const send = (message: object) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    };
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return socket.destroy();
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        let message: Message;
        try {
          message = JSON.parse(line);
        } catch {
          send({ id: null, error: { code: -32700, message: 'Parse error' } });
          continue;
        }
        void this.handle(message, calls, send);
      }
    });
    // An agent that goes away stops waiting; a pending submission is withdrawn with it.
    socket.on('close', () => {
      this.sockets.delete(socket);
      for (const call of calls.values()) call.abort();
      this.log.write('debug', 'edits.mcp.closed', { pendingCalls: calls.size });
    });
    socket.on('error', (error) => this.log.write('warn', 'edits.mcp.socket_error', diagnosticError(error)));
  }

  private async handle(message: Message, calls: Map<string | number, AbortController>, send: (message: object) => void) {
    const { id, method, params = {} } = message;
    if (method === 'notifications/cancelled') return calls.get(params.requestId as string | number)?.abort();
    // Other notifications and responses need no answer.
    if (id == null || !method) return;
    if (method === 'initialize') {
      const client = params.clientInfo as { name?: unknown; version?: unknown } | undefined;
      this.log.write('info', 'edits.mcp.initialized', {
        protocolVersion: String(params.protocolVersion).slice(0, 40),
        client: String(client?.name).slice(0, 80),
        clientVersion: String(client?.version).slice(0, 40),
      });
      return send({
        id,
        result: {
          protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'warden', version: '1' },
        },
      });
    }
    if (method === 'ping') return send({ id, result: {} });
    if (method === 'tools/list') {
      this.log.write('info', 'edits.mcp.tools_listed', { tools: TOOLS.length });
      return send({ id, result: { tools: TOOLS } });
    }
    if (method !== 'tools/call') return send({ id, error: { code: -32601, message: `Unsupported method ${method}` } });
    const call = new AbortController();
    calls.set(id, call);
    const started = Date.now();
    try {
      const result = await this.session.call(String(params.name), params.arguments, call.signal);
      send({ id, result: { content: [{ type: 'text', text: result.text }], isError: result.isError } });
      this.log.write('debug', 'edits.mcp.call', { tool: String(params.name).slice(0, 40), isError: result.isError, durationMs: Date.now() - started });
    } catch (error) {
      this.log.write('error', 'edits.mcp.call_failed', { tool: String(params.name).slice(0, 40), ...diagnosticError(error) });
      send({ id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } });
    } finally {
      calls.delete(id);
    }
  }
}
