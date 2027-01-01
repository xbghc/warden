import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { DiagnosticLog, diagnosticError, EditError } from '@warden/shared';
import type { ModelProviderConfig } from '../acp/contracts.js';
import { EDIT_INSTRUCTIONS } from './instructions.js';
import {
  ProviderApiError,
  createOpenAiChatExchange,
  createOpenAiResponsesExchange,
  normalizeAnthropicBaseUrl,
  resolveProviderApiKey,
  type AgentToolSpec,
  type ParsedToolCall,
  type WireTurnExchange,
} from './openai-transport.js';
import { EDIT_TOOL_SPECS, isGitMetadataSegment, resolveInRoot, type EditSession, type EditToolResult } from './session.js';

const MAX_READ = 400_000;
const MAX_ENTRIES = 500;
const MAX_MATCHES = 100;
const MAX_SEARCH_FILE = 1_000_000;
const SKIPPED = new Set(['.git', 'node_modules']);

const string = { type: 'string' };

export const AGENT_TOOL_SPECS: AgentToolSpec[] = [
  {
    name: 'read_file',
    description: 'Read a text file. Always returns the file as the user has it, without your edits.',
    properties: { path: string },
    required: ['path'],
  },
  {
    name: 'list_files',
    description: 'List the entries of a directory. Use "." for the project folder.',
    properties: { path: string },
    required: ['path'],
  },
  {
    name: 'search_files',
    description: 'Find lines containing a literal string. Searches the directory at path recursively. Returns path:line: text.',
    properties: { query: string, path: string },
    required: ['query', 'path'],
  },
  ...EDIT_TOOL_SPECS,
];

const tool = (name: string, description: string, properties: Record<string, object>, required: string[]): Anthropic.Tool => ({
  name,
  description,
  // Large file contents arrive as they are generated; inputs are validated before use below.
  eager_input_streaming: true,
  input_schema: { type: 'object', properties, required },
});

/** The complete tool surface: three ways to read the user's files and five task/edit tools. No commands. */
export const AGENT_TOOLS: Anthropic.Tool[] = AGENT_TOOL_SPECS.map((spec) => tool(spec.name, spec.description, spec.properties, spec.required));
const EDIT_TOOL_NAMES = new Set(EDIT_TOOL_SPECS.map((spec) => spec.name));

export interface EditAgentOptions {
  /** Optional pre-built Anthropic SDK client (used by unit tests and custom Anthropic callers). */
  client?: Anthropic;
  /** Optional named model provider (`anthropic`, `openai-chat` or `openai-responses`). */
  provider?: ModelProviderConfig;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  model: string;
  root: string;
  session: EditSession;
  instructions?: string;
  onText?(delta: string): void;
  onTool?(event: { name: string; input: unknown; result: EditToolResult }): void;
  log?: DiagnosticLog;
  maxTokens?: number;
  /** Model requests allowed for one user message, so a confused model cannot loop unattended. */
  maxRequests?: number;
}

export type EditAgentOutcome = 'replied' | 'submitted';

class TerminalTurnError extends Error {}

function createAnthropicExchange(client: Anthropic, providerId = 'anthropic'): WireTurnExchange<Anthropic.ContentBlock[]> {
  const messages: Anthropic.MessageParam[] = [];
  return {
    checkpoint: () => messages.length,
    rollback: (point) => {
      messages.length = point;
    },
    pushUserPrompt: (text) => {
      messages.push({ role: 'user', content: text });
    },
    async requestTurn({ model, instructions, maxTokens, signal, onText, log, requestIndex }) {
      const started = Date.now();
      const stream = client.messages.stream(
        {
          model,
          max_tokens: maxTokens,
          system: instructions,
          tools: AGENT_TOOLS,
          cache_control: { type: 'ephemeral' },
          messages,
        },
        { signal },
      );
      if (onText) stream.on('text', onText);
      const message = await stream.finalMessage();
      log.write('debug', 'edits.agent.response', {
        request: requestIndex,
        provider: providerId,
        wireApi: 'anthropic',
        stopReason: message.stop_reason,
        durationMs: Date.now() - started,
        inputTokens: message.usage.input_tokens,
        cacheReadTokens: message.usage.cache_read_input_tokens,
        outputTokens: message.usage.output_tokens,
      });
      if (message.stop_reason === 'refusal') throw new TerminalTurnError('The model declined this request.');
      const calls: ParsedToolCall[] = message.content
        .filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use')
        .map((block) => ({ id: block.id, name: block.name, input: block.input }));
      // A tool input cut off at the limit can still parse; never run it.
      if (message.stop_reason === 'max_tokens' && calls.length) {
        throw new TerminalTurnError('The model ran out of output while writing an edit. Ask for smaller edits.');
      }
      return { calls, historyState: message.content };
    },
    pushAssistantAndResults(content, results) {
      messages.push({ role: 'assistant', content });
      if (results.length > 0) {
        messages.push({
          role: 'user',
          content: results.map(
            (res): Anthropic.ToolResultBlockParam => ({
              type: 'tool_result',
              tool_use_id: res.id,
              content: res.text,
              is_error: res.isError,
            }),
          ),
        });
      }
    },
  };
}

function buildProviderExchange(options: EditAgentOptions): WireTurnExchange<unknown> {
  const provider = options.provider;
  if (provider && provider.wireApi === 'openai-chat') {
    return createOpenAiChatExchange(provider, options.env, options.fetch) as WireTurnExchange<unknown>;
  }
  if (provider && provider.wireApi === 'openai-responses') {
    return createOpenAiResponsesExchange(provider, options.env, options.fetch) as WireTurnExchange<unknown>;
  }
  if (options.client) {
    return createAnthropicExchange(options.client, provider?.id ?? 'anthropic') as WireTurnExchange<unknown>;
  }
  const apiKey = provider ? resolveProviderApiKey(provider, options.env) : undefined;
  const baseURL = normalizeAnthropicBaseUrl(provider?.baseUrl);
  const anthropicClient = new Anthropic({
    ...(apiKey ? { apiKey } : {}),
    ...(baseURL ? { baseURL } : {}),
    ...(provider?.headers ? { defaultHeaders: provider.headers } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return createAnthropicExchange(anthropicClient, provider?.id ?? 'anthropic') as WireTurnExchange<unknown>;
}

/**
 * A task's conversation with a model over a configured API provider (`anthropic`, `openai-chat`
 * or `openai-responses`). Warden runs the loop and owns every tool, so the model can read the
 * user's files and propose edits and has no way to write or execute anything. Once `submit` saves
 * a proposal, the turn ends without another request.
 */
export class EditAgent {
  private readonly log: DiagnosticLog;
  private readonly exchange: WireTurnExchange<unknown>;
  private running = false;

  constructor(private readonly options: EditAgentOptions) {
    this.log = (options.log ?? new DiagnosticLog()).child({ component: 'edits.agent' });
    this.exchange = buildProviderExchange(options);
  }

  /** Runs until the model stops calling tools or submits a proposal. */
  async send(text: string, signal: AbortSignal): Promise<EditAgentOutcome> {
    const { session } = this.options;
    if (this.running) throw new Error('A request is already running in this task.');
    if (session.snapshot().finished) throw new Error('This task is finished.');
    this.running = true;
    // A failed turn is removed whole so the next message starts from a valid history.
    const checkpoint = this.exchange.checkpoint();
    this.exchange.pushUserPrompt(text);
    session.turnStarted();
    let malformed = 0;
    try {
      for (let request = 1; request <= (this.options.maxRequests ?? 100); request++) {
        let turnResult: { calls: ParsedToolCall[]; historyState: unknown };
        try {
          turnResult = await this.exchange.requestTurn({
            model: this.options.model,
            instructions: this.options.instructions ?? EDIT_INSTRUCTIONS,
            tools: AGENT_TOOL_SPECS,
            maxTokens: this.options.maxTokens ?? 32_000,
            signal,
            onText: this.options.onText,
            log: this.log,
            requestIndex: request,
          });
          malformed = 0;
        } catch (error) {
          // An unparseable tool input or a dropped stream is worth one more attempt; API errors and terminal stop reasons are not.
          if (
            signal.aborted ||
            error instanceof Anthropic.APIError ||
            error instanceof ProviderApiError ||
            error instanceof TerminalTurnError ||
            malformed++ >= 2
          ) {
            throw error;
          }
          this.log.write('warn', 'edits.agent.retry', { request, ...diagnosticError(error) });
          continue;
        }
        const { calls, historyState } = turnResult;
        if (!calls.length) {
          this.exchange.pushAssistantAndResults(historyState, []);
          return 'replied';
        }
        const results = await Promise.all(
          calls.map(async (call) => {
            const result = await this.run(call.name, call.input, signal);
            this.options.onTool?.({ name: call.name, input: call.input, result });
            return { id: call.id, text: result.text, isError: result.isError };
          }),
        );
        this.exchange.pushAssistantAndResults(historyState, results);
        // Persisted submission ends the proposal turn immediately without another API request.
        if (session.snapshot().submitted) return 'submitted';
        if (signal.aborted) throw new Error('Stopped.');
      }
      throw new Error('The model made too many requests for one message. Nothing was applied.');
    } catch (error) {
      this.exchange.rollback(checkpoint);
      this.log.write('info', 'edits.agent.turn_failed', { aborted: signal.aborted, ...diagnosticError(error) });
      throw error;
    } finally {
      this.running = false;
    }
  }

  private async run(name: string, input: unknown, signal: AbortSignal): Promise<EditToolResult> {
    try {
      if (EDIT_TOOL_NAMES.has(name)) return await this.options.session.call(name, input, signal);
      const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
      if (name === 'read_file') return { text: await this.read(args.path), isError: false };
      if (name === 'list_files') return { text: await this.list(args.path), isError: false };
      if (name === 'search_files') return { text: await this.search(args.query, args.path), isError: false };
      throw new EditError('invalid_input', `Unknown tool ${name}.`);
    } catch (error) {
      // A tool failure is the model's to see and correct; it must not end the conversation.
      const code = error instanceof EditError ? error.code : (error as NodeJS.ErrnoException).code;
      this.log.write('info', 'edits.agent.tool_failed', { tool: name.slice(0, 40), code });
      return { text: `Error${code ? ` (${code})` : ''}: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  }

  private async read(input: unknown) {
    const { absolute, relative } = await resolveInRoot(this.options.root, input);
    const info = await lstat(absolute);
    if (!info.isFile()) throw new EditError('invalid_input', `${relative} is not a file. Use list_files for directories.`);
    // Returning part of a file would invite edits against text the model never saw.
    if (info.size > MAX_READ) throw new EditError('invalid_input', `${relative} is too large to read (${info.size} bytes).`);
    return readFile(absolute, 'utf8');
  }

  private async list(input: unknown) {
    const { absolute } = await resolveInRoot(this.options.root, input, true);
    const entries = (await readdir(absolute, { withFileTypes: true }))
      .filter((entry) => !isGitMetadataSegment(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    const lines = entries.slice(0, MAX_ENTRIES).map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    if (entries.length > MAX_ENTRIES) lines.push(`(${entries.length - MAX_ENTRIES} more entries not shown)`);
    return lines.join('\n') || '(empty directory)';
  }

  private async search(query: unknown, input: unknown) {
    if (typeof query !== 'string' || !query) throw new EditError('invalid_input', 'query must be a non-empty string.');
    const start = await resolveInRoot(this.options.root, input, true);
    const matches: string[] = [];
    const pending = [start.absolute];
    while (pending.length && matches.length < MAX_MATCHES) {
      const directory = pending.pop()!;
      for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const file = path.join(directory, entry.name);
        // Symlinks are not followed: a link must not lead the search out of the folder.
        if (entry.isDirectory()) {
          if (!SKIPPED.has(entry.name) && !isGitMetadataSegment(entry.name)) pending.push(file);
        } else if (entry.isFile() && (await stat(file)).size <= MAX_SEARCH_FILE) {
          const content = await readFile(file, 'utf8');
          if (!content.includes(query) || content.includes('\0')) continue;
          const relative = path.relative(this.options.root, file).split(path.sep).join('/');
          for (const [index, line] of content.split('\n').entries()) {
            if (line.includes(query) && matches.length < MAX_MATCHES) matches.push(`${relative}:${index + 1}: ${line.trim().slice(0, 300)}`);
          }
        }
      }
    }
    if (matches.length >= MAX_MATCHES) matches.push(`(stopped at ${MAX_MATCHES} matches; narrow the query or path)`);
    return matches.join('\n') || 'No matches.';
  }
}
