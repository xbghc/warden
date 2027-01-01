import type { DiagnosticLog } from '@warden/shared';
import type { ModelProviderConfig, ModelWireApi } from '../acp/contracts.js';

export interface AgentToolSpec {
  name: string;
  description: string;
  properties: Record<string, object>;
  required: string[];
}

export interface ParsedToolCall {
  id: string;
  name: string;
  input: unknown;
}

export class ProviderApiError extends Error {
  constructor(
    readonly providerName: string,
    readonly providerId: string,
    readonly status: number | undefined,
    message: string,
    readonly envKey?: string,
  ) {
    super(message);
    this.name = 'ProviderApiError';
  }
}

export function normalizeAnthropicBaseUrl(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
}

export function resolveWireEndpointUrl(baseUrl: string, wireApi: Exclude<ModelWireApi, 'anthropic'>): string {
  const parsed = new URL(baseUrl.trim());
  const suffix = wireApi === 'openai-responses' ? '/responses' : '/chat/completions';
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith(suffix)) {
    parsed.pathname = cleanPath;
  } else if (!cleanPath) {
    parsed.pathname = `/v1${suffix}`;
  } else {
    parsed.pathname = `${cleanPath}${suffix}`;
  }
  return parsed.toString();
}

function isLoopbackUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function resolveProviderApiKey(provider: ModelProviderConfig, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (provider.apiKey?.trim()) return provider.apiKey.trim();
  if (provider.envKey) {
    const fromEnv = env[provider.envKey]?.trim();
    if (fromEnv) return fromEnv;
  }
  if (provider.wireApi === 'anthropic' && (!provider.envKey || provider.envKey === 'ANTHROPIC_API_KEY')) {
    return undefined;
  }
  if (provider.wireApi !== 'anthropic' && !provider.envKey && isLoopbackUrl(provider.baseUrl)) {
    return undefined;
  }
  const hint = provider.envKey
    ? `set ${provider.envKey} in the environment or set "apiKey" on modelProviders.${provider.id} in config.jsonc`
    : `set "apiKey" or "envKey" on modelProviders.${provider.id} in config.jsonc`;
  throw new ProviderApiError(provider.name, provider.id, 401, `Missing API key for ${provider.name}: ${hint}.`, provider.envKey);
}

async function readErrorBody(response: Response): Promise<string> {
  const raw = await response.text().catch(() => '');
  if (!raw.trim()) return response.statusText || `HTTP ${response.status}`;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
      return parsed.error.message.trim();
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // Plain-text error body.
  }
  return raw.trim().slice(0, 1_000);
}

async function* iterateSseData(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines: string[] = [];

  const flushLine = (rawLine: string): string | undefined => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      if (dataLines.length === 0) return undefined;
      const joined = dataLines.join('\n');
      dataLines = [];
      return joined;
    }
    if (line.startsWith(':')) return undefined;
    if (line.startsWith('data:')) {
      const payload = line.slice(5);
      dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
    }
    return undefined;
  };

  try {
    for (;;) {
      if (signal.aborted) throw new Error('Stopped.');
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const current = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const eventData = flushLine(current);
        if (eventData !== undefined) {
          if (eventData.trim() === '[DONE]') return;
          yield eventData;
        }
        nl = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const tailEvent = flushLine(buffer);
      if (tailEvent !== undefined && tailEvent.trim() !== '[DONE]') yield tailEvent;
    }
    const finalEvent = flushLine('');
    if (finalEvent !== undefined && finalEvent.trim() !== '[DONE]') yield finalEvent;
  } finally {
    reader.releaseLock();
  }
}

function buildRequestHeaders(provider: ModelProviderConfig, apiKey: string | undefined): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    ...(provider.headers ?? {}),
  };
}

interface ChatCompletionMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface WireTurnExchange<THistory> {
  checkpoint(): number;
  rollback(point: number): void;
  pushUserPrompt(text: string): void;
  requestTurn(options: {
    model: string;
    instructions: string;
    tools: readonly AgentToolSpec[];
    maxTokens: number;
    signal: AbortSignal;
    onText?: (delta: string) => void;
    log: DiagnosticLog;
    requestIndex: number;
  }): Promise<{ calls: ParsedToolCall[]; historyState: THistory }>;
  pushAssistantAndResults(historyState: THistory, results: ReadonlyArray<{ id: string; text: string; isError: boolean }>): void;
}

/** OpenAI Chat Completions (`/v1/chat/completions`) multi-turn tool conversation. */
export function createOpenAiChatExchange(
  provider: ModelProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): WireTurnExchange<ChatCompletionMessage> {
  if (!provider.baseUrl) {
    throw new ProviderApiError(provider.name, provider.id, undefined, `modelProviders.${provider.id}.baseUrl is required for wireApi "openai-chat".`);
  }
  const endpoint = resolveWireEndpointUrl(provider.baseUrl, 'openai-chat');
  const messages: ChatCompletionMessage[] = [];

  return {
    checkpoint: () => messages.length,
    rollback: (point) => {
      messages.length = point;
    },
    pushUserPrompt: (text) => {
      messages.push({ role: 'user', content: text });
    },
    async requestTurn({ model, instructions, tools, maxTokens, signal, onText, log, requestIndex }) {
      const apiKey = resolveProviderApiKey(provider, env);
      const started = Date.now();
      const openAiTools = tools.map((spec) => ({
        type: 'function' as const,
        function: {
          name: spec.name,
          description: spec.description,
          parameters: {
            type: 'object',
            properties: spec.properties,
            required: spec.required,
          },
        },
      }));

      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: buildRequestHeaders(provider, apiKey),
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: instructions }, ...messages],
          tools: openAiTools,
          max_tokens: maxTokens,
          stream: true,
        }),
        signal,
      });

      if (!response.ok) {
        const detail = await readErrorBody(response);
        throw new ProviderApiError(provider.name, provider.id, response.status, detail, provider.envKey);
      }

      let contentText = '';
      let reasoningText = '';
      let finishReason: string | null = null;
      const rawCalls = new Map<number, { id: string; name: string; args: string }>();
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();

      if (contentType.includes('application/json') || !response.body) {
        const json = (await response.json()) as {
          choices?: Array<{
            finish_reason?: string | null;
            message?: {
              content?: string | null;
              reasoning_content?: string | null;
              tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
            };
          }>;
        };
        const choice = json.choices?.[0];
        finishReason = choice?.finish_reason ?? null;
        if (typeof choice?.message?.content === 'string' && choice.message.content) {
          contentText = choice.message.content;
          onText?.(contentText);
        }
        if (typeof choice?.message?.reasoning_content === 'string') {
          reasoningText = choice.message.reasoning_content;
        }
        for (const [idx, tc] of (choice?.message?.tool_calls ?? []).entries()) {
          rawCalls.set(idx, {
            id: tc.id || `call_${requestIndex}_${idx + 1}`,
            name: tc.function?.name ?? '',
            args: tc.function?.arguments ?? '{}',
          });
        }
      } else {
        for await (const data of iterateSseData(response.body, signal)) {
          const chunk = JSON.parse(data) as {
            error?: { message?: string };
            choices?: Array<{
              finish_reason?: string | null;
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
          };
          if (chunk.error?.message) {
            throw new ProviderApiError(provider.name, provider.id, 500, chunk.error.message, provider.envKey);
          }
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta;
          if (!delta) continue;
          if (typeof delta.content === 'string' && delta.content) {
            contentText += delta.content;
            onText?.(delta.content);
          }
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            reasoningText += delta.reasoning_content;
          }
          for (const tc of delta.tool_calls ?? []) {
            const idx = tc.index ?? 0;
            let entry = rawCalls.get(idx);
            if (!entry) {
              entry = { id: tc.id ?? '', name: '', args: '' };
              rawCalls.set(idx, entry);
            }
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name += tc.function.name;
            if (tc.function?.arguments) entry.args += tc.function.arguments;
          }
        }
      }

      const orderedRaw = [...rawCalls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, item], idx) => ({
          id: item.id || `call_${requestIndex}_${idx + 1}`,
          name: item.name,
          args: item.args || '{}',
        }));

      if (finishReason === 'content_filter') {
        throw new ProviderApiError(provider.name, provider.id, 422, 'The model declined this request.', provider.envKey);
      }
      if (finishReason === 'length' && orderedRaw.length > 0) {
        throw new ProviderApiError(
          provider.name,
          provider.id,
          422,
          'The model ran out of output while writing an edit. Ask for smaller edits.',
          provider.envKey,
        );
      }

      const parsedCalls: ParsedToolCall[] = orderedRaw.map((call) => ({
        id: call.id,
        name: call.name,
        input: JSON.parse(call.args),
      }));

      log.write('debug', 'edits.agent.response', {
        request: requestIndex,
        provider: provider.id,
        wireApi: 'openai-chat',
        stopReason: finishReason ?? 'stop',
        durationMs: Date.now() - started,
        toolCalls: parsedCalls.length,
      });

      const assistantMsg: ChatCompletionMessage = {
        role: 'assistant',
        content: contentText || null,
        ...(reasoningText ? { reasoning_content: reasoningText } : {}),
        ...(orderedRaw.length > 0
          ? {
              tool_calls: orderedRaw.map((call) => ({
                id: call.id,
                type: 'function' as const,
                function: { name: call.name, arguments: call.args },
              })),
            }
          : {}),
      };

      return { calls: parsedCalls, historyState: assistantMsg };
    },
    pushAssistantAndResults(assistantMsg, results) {
      messages.push(assistantMsg);
      for (const res of results) {
        messages.push({
          role: 'tool',
          tool_call_id: res.id,
          content: res.text,
        });
      }
    },
  };
}

interface ResponsesOutputItem {
  type: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
  [key: string]: unknown;
}

/** OpenAI Responses API (`/v1/responses`) multi-turn tool conversation. */
export function createOpenAiResponsesExchange(
  provider: ModelProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): WireTurnExchange<ResponsesOutputItem[]> {
  if (!provider.baseUrl) {
    throw new ProviderApiError(provider.name, provider.id, undefined, `modelProviders.${provider.id}.baseUrl is required for wireApi "openai-responses".`);
  }
  const endpoint = resolveWireEndpointUrl(provider.baseUrl, 'openai-responses');
  const inputItems: unknown[] = [];

  return {
    checkpoint: () => inputItems.length,
    rollback: (point) => {
      inputItems.length = point;
    },
    pushUserPrompt: (text) => {
      inputItems.push({ role: 'user', content: text });
    },
    async requestTurn({ model, instructions, tools, maxTokens, signal, onText, log, requestIndex }) {
      const apiKey = resolveProviderApiKey(provider, env);
      const started = Date.now();
      const responseTools = tools.map((spec) => ({
        type: 'function' as const,
        name: spec.name,
        description: spec.description,
        parameters: {
          type: 'object',
          properties: spec.properties,
          required: spec.required,
        },
      }));

      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: buildRequestHeaders(provider, apiKey),
        body: JSON.stringify({
          model,
          instructions,
          input: inputItems,
          tools: responseTools,
          max_output_tokens: maxTokens,
          stream: true,
        }),
        signal,
      });

      if (!response.ok) {
        const detail = await readErrorBody(response);
        throw new ProviderApiError(provider.name, provider.id, response.status, detail, provider.envKey);
      }

      let status = 'completed';
      const outputItems: ResponsesOutputItem[] = [];
      let streamedText = false;
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();

      if (contentType.includes('application/json') || !response.body) {
        const json = (await response.json()) as {
          status?: string;
          error?: { message?: string };
          output?: ResponsesOutputItem[];
        };
        if (json.error?.message) {
          throw new ProviderApiError(provider.name, provider.id, 500, json.error.message, provider.envKey);
        }
        status = json.status ?? 'completed';
        outputItems.push(...(json.output ?? []));
      } else {
        const byIndex = new Map<number, ResponsesOutputItem>();
        const argBuffers = new Map<number, string>();
        for await (const data of iterateSseData(response.body, signal)) {
          const event = JSON.parse(data) as {
            type?: string;
            delta?: string;
            output_index?: number;
            item?: ResponsesOutputItem;
            response?: {
              status?: string;
              error?: { message?: string };
              output?: ResponsesOutputItem[];
            };
            error?: { message?: string };
          };
          if (event.error?.message || event.response?.error?.message) {
            throw new ProviderApiError(
              provider.name,
              provider.id,
              500,
              event.error?.message ?? event.response?.error?.message ?? 'Responses stream error.',
              provider.envKey,
            );
          }
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta) {
            streamedText = true;
            onText?.(event.delta);
          } else if (event.type === 'response.output_item.added' && event.item && typeof event.output_index === 'number') {
            byIndex.set(event.output_index, { ...event.item });
          } else if (event.type === 'response.function_call_arguments.delta' && typeof event.delta === 'string' && typeof event.output_index === 'number') {
            argBuffers.set(event.output_index, (argBuffers.get(event.output_index) ?? '') + event.delta);
          } else if (event.type === 'response.output_item.done' && event.item && typeof event.output_index === 'number') {
            byIndex.set(event.output_index, { ...event.item });
          } else if ((event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') && event.response) {
            if (event.response.status) status = event.response.status;
            if (Array.isArray(event.response.output) && event.response.output.length > 0) {
              outputItems.length = 0;
              outputItems.push(...event.response.output);
            }
          }
        }
        if (outputItems.length === 0 && byIndex.size > 0) {
          for (const [idx, item] of [...byIndex.entries()].sort(([a], [b]) => a - b)) {
            if (item.type === 'function_call' && !item.arguments && argBuffers.has(idx)) {
              item.arguments = argBuffers.get(idx);
            }
            outputItems.push(item);
          }
        }
      }

      if (!streamedText && onText) {
        for (const item of outputItems) {
          if (item.type === 'message' && Array.isArray(item.content)) {
            for (const part of item.content) {
              if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string' && part.text) {
                onText(part.text);
              }
            }
          }
        }
      }

      const fnCalls = outputItems.filter((item) => item.type === 'function_call');
      if (status === 'incomplete' && fnCalls.length > 0) {
        throw new ProviderApiError(
          provider.name,
          provider.id,
          422,
          'The model ran out of output while writing an edit. Ask for smaller edits.',
          provider.envKey,
        );
      }

      const parsedCalls: ParsedToolCall[] = fnCalls.map((item, idx) => ({
        id: item.call_id || item.id || `call_${requestIndex}_${idx + 1}`,
        name: item.name ?? '',
        input: JSON.parse(item.arguments || '{}'),
      }));

      log.write('debug', 'edits.agent.response', {
        request: requestIndex,
        provider: provider.id,
        wireApi: 'openai-responses',
        stopReason: status,
        durationMs: Date.now() - started,
        toolCalls: parsedCalls.length,
      });

      return { calls: parsedCalls, historyState: outputItems };
    },
    pushAssistantAndResults(outputItems, results) {
      for (const item of outputItems) {
        inputItems.push(item);
      }
      for (const res of results) {
        inputItems.push({
          type: 'function_call_output',
          call_id: res.id,
          output: res.text,
        });
      }
    },
  };
}
