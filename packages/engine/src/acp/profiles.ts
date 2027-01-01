import type { AcpProfile, ModelProviderConfig, ModelWireApi, MultiRunSlot } from './contracts.js';

export const MAX_MULTI_RUN_AGENTS = 8;

export function parseMultiRunAgents(value: unknown, field = 'warden.multiRunAgents'): MultiRunSlot[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MULTI_RUN_AGENTS) {
    throw new Error(`${field} must be an array of at most ${MAX_MULTI_RUN_AGENTS} entries.`);
  }
  const allowedKeys = new Set(['agent', 'provider', 'label', 'prompt', 'model']);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Identifiers appear in UI labels and diagnostic logs.
  const singleLine = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);

  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${field}[${index}] must be an object with an "agent" or "provider" field.`);
    }
    const raw = entry as Record<string, unknown>;
    const unsupported = Object.keys(raw).filter((key) => !allowedKeys.has(key));
    if (unsupported.length > 0) {
      throw new Error(`Unsupported ${field}[${index}] fields: ${unsupported.join(', ')}. Use agent, provider, label, prompt and model.`);
    }
    const hasAgent = raw.agent !== undefined;
    const hasProvider = raw.provider !== undefined;
    if (hasAgent === hasProvider) {
      throw new Error(`${field}[${index}] must specify either "agent" (for an ACP profile) or "provider" (for a model provider), not both.`);
    }
    let agent: string | undefined;
    let provider: string | undefined;
    if (hasAgent) {
      if (!singleLine(raw.agent, 100)) {
        throw new Error(`${field}[${index}].agent must be a nonempty agent name of at most 100 characters without control characters.`);
      }
      agent = (raw.agent as string).trim();
    }
    if (hasProvider) {
      if (!singleLine(raw.provider, 100)) {
        throw new Error(`${field}[${index}].provider must be a nonempty provider ID of at most 100 characters without control characters.`);
      }
      provider = (raw.provider as string).trim();
    }
    if (raw.label !== undefined && !singleLine(raw.label, 80)) {
      throw new Error(`${field}[${index}].label must be a nonempty single-line string of at most 80 characters.`);
    }
    if (raw.prompt !== undefined && (typeof raw.prompt !== 'string' || raw.prompt.length > 20_000 || raw.prompt.includes('\0'))) {
      throw new Error(`${field}[${index}].prompt must be a string of at most 20,000 characters without NUL bytes.`);
    }
    if (raw.model !== undefined) {
      if (!provider && agent !== 'anthropic') {
        throw new Error(`${field}[${index}].model requires "provider" (or agent: "anthropic"); configure ACP models on the profile in acpAgents.`);
      }
      if (!singleLine(raw.model, 200)) {
        throw new Error(`${field}[${index}].model must be a nonempty model ID of at most 200 characters.`);
      }
    }
    const label = typeof raw.label === 'string' ? raw.label.trim() : undefined;
    const prompt = typeof raw.prompt === 'string' && raw.prompt.trim() ? raw.prompt.trim() : undefined;
    const model = typeof raw.model === 'string' ? raw.model.trim() : undefined;
    return {
      ...(agent ? { agent } : {}),
      ...(provider ? { provider } : {}),
      ...(label ? { label } : {}),
      ...(prompt ? { prompt } : {}),
      ...(model ? { model } : {}),
    };
  });
}

export function resolveMultiRunLabels(slots: readonly MultiRunSlot[]): string[] {
  const bases = slots.map((slot) => {
    if (slot.label) return slot.label;
    if (slot.provider) return slot.model ?? slot.provider;
    if (slot.agent === 'anthropic') return slot.model ?? 'anthropic';
    return slot.agent ?? 'candidate';
  });
  const counts = new Map<string, number>();
  for (const base of bases) counts.set(base, (counts.get(base) ?? 0) + 1);
  const seen = new Map<string, number>();
  return bases.map((base) => {
    if ((counts.get(base) ?? 0) <= 1) return base;
    const index = (seen.get(base) ?? 0) + 1;
    seen.set(base, index);
    return `${base} #${index}`;
  });
}

export function composeSlotPrompt(taskPrompt: string, slotPrompt?: string): string {
  const extra = slotPrompt?.trim();
  if (!extra) return taskPrompt;
  return `${taskPrompt}\n\nAdditional instructions for this implementation:\n${extra}`;
}

export function parseAllowedTools(value: unknown, field = 'warden.acpAllowedTools'): string[] {
  if (!Array.isArray(value) || value.length > 200) throw new Error(`${field} must be an array of at most 200 tool names or kinds.`);
  return value.map((entry) => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Tool names appear in settings and diagnostic logs.
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 500 || /[\x00-\x1f\x7f]/.test(entry))
      throw new Error(`${field} entries must be nonempty strings of at most 500 characters without control characters.`);
    return entry.trim();
  });
}

function parseConfigOptions(value: unknown): Record<string, string | boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Agent configOptions must map option IDs to string or boolean values.');
  const entries = Object.entries(value);
  if (entries.length > 50) throw new Error('Agent configOptions must contain no more than 50 entries.');
  const result: Record<string, string | boolean> = {};
  for (const [key, item] of entries) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Option IDs and values are sent over ACP and logged on failure.
    if (!key.trim() || key.length > 500 || /[\x00-\x1f\x7f]/.test(key)) throw new Error('Agent configOptions keys must be nonempty strings.');
    if (typeof item === 'boolean') {
      result[key] = item;
      continue;
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Option IDs and values are sent over ACP and logged on failure.
    if (typeof item !== 'string' || !item.trim() || item.length > 500 || /[\x00-\x1f\x7f]/.test(item))
      throw new Error(`Agent configOptions["${key}"] must be a nonempty string or a boolean.`);
    result[key] = item;
  }
  return result;
}

/** Executable profiles come only from user settings, never from task content. */
export function parseAcpProfiles(value: unknown): AcpProfile[] {
  if (value === undefined) return [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('warden.acpAgents must be an object of named agents.');
  const entries = Object.entries(value);
  if (entries.length > 40) throw new Error('warden.acpAgents must contain no more than 40 profiles.');
  const text = (v: unknown, max: number) => typeof v === 'string' && v.length <= max && !v.includes('\0');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Session option values are protocol identifiers.
  const optionValue = (v: unknown) => typeof v === 'string' && !!v.trim() && v.length <= 500 && !/[\x00-\x1f\x7f]/.test(v);
  const allowedKeys = new Set(['label', 'command', 'args', 'env', 'type', 'model', 'mode', 'thoughtLevel', 'configOptions', 'allowedTools']);
  return entries.map(([name, entry]) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid agent profile.');
    const p = entry as Record<string, unknown>;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Agent names appear in UI and diagnostic logs.
    if (!name.trim() || name.length > 100 || /[\x00-\x1f\x7f]/.test(name))
      throw new Error('Agent names must be nonempty, at most 100 characters and contain no control characters.');
    const unsupported = Object.keys(p).filter((key) => !allowedKeys.has(key));
    if (unsupported.length)
      throw new Error(
        `Unsupported agent settings: ${unsupported.join(', ')}. Use command, args, env, model, mode, thoughtLevel, configOptions and allowedTools.`,
      );
    if (p.type !== undefined && p.type !== 'custom') throw new Error('Only custom stdio ACP agents are supported.');
    const label = p.label !== undefined ? p.label : name;
    if (!text(label, 200) || !(label as string).trim() || !text(p.command, 4000) || !(p.command as string).trim())
      throw new Error('Agent profiles require a valid label and command.');
    if (p.args !== undefined && (!Array.isArray(p.args) || p.args.length > 100 || !p.args.every((arg) => text(arg, 8000))))
      throw new Error('Agent args must be an array of strings.');
    if (
      p.env !== undefined &&
      (!p.env ||
        typeof p.env !== 'object' ||
        Array.isArray(p.env) ||
        Object.entries(p.env).some(([key, val]) => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) || !text(val, 16000)))
    )
      throw new Error('Agent env must map environment variable names to strings.');
    for (const field of ['model', 'mode', 'thoughtLevel'] as const)
      if (p[field] !== undefined && !optionValue(p[field])) throw new Error(`Agent ${field} must be a nonempty string of at most 500 characters.`);
    return {
      id: name,
      label: label as string,
      command: p.command as string,
      args: (p.args as string[] | undefined) ?? [],
      ...(p.env === undefined ? {} : { env: p.env as Record<string, string> }),
      ...(p.model === undefined ? {} : { model: p.model as string }),
      ...(p.mode === undefined ? {} : { mode: p.mode as string }),
      ...(p.thoughtLevel === undefined ? {} : { thoughtLevel: p.thoughtLevel as string }),
      ...(p.configOptions === undefined ? {} : { configOptions: parseConfigOptions(p.configOptions) }),
      ...(p.allowedTools === undefined ? {} : { allowedTools: parseAllowedTools(p.allowedTools, 'Agent allowedTools') }),
    };
  });
}

export const BUILTIN_MODEL_PROVIDERS: Readonly<Record<string, ModelProviderConfig>> = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    wireApi: 'anthropic',
    envKey: 'ANTHROPIC_API_KEY',
    model: 'claude-haiku-5-5',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    wireApi: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    model: 'gpt-4.1',
  },
};

const VALID_WIRE_APIS = new Set<ModelWireApi>(['anthropic', 'openai-chat', 'openai-responses']);

export function parseModelProviders(value: unknown, field = 'modelProviders'): Record<string, ModelProviderConfig> {
  const merged: Record<string, ModelProviderConfig> = {
    anthropic: { ...BUILTIN_MODEL_PROVIDERS.anthropic! },
    openai: { ...BUILTIN_MODEL_PROVIDERS.openai! },
  };
  if (value === undefined) return merged;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object of named model providers.`);
  }
  const entries = Object.entries(value);
  if (entries.length > 40) throw new Error(`${field} must contain no more than 40 providers.`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Provider fields appear in HTTP headers/URLs and UI labels.
  const singleLine = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
  const allowedKeys = new Set(['name', 'wireApi', 'baseUrl', 'envKey', 'apiKey', 'headers', 'model']);

  for (const [id, rawEntry] of entries) {
    if (!singleLine(id, 100) || id !== id.trim()) {
      throw new Error(`Model provider ID "${id}" must be a nonempty trimmed name of at most 100 characters without control characters.`);
    }
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      throw new Error(`${field}.${id} must be an object.`);
    }
    const raw = rawEntry as Record<string, unknown>;
    const unsupported = Object.keys(raw).filter((key) => !allowedKeys.has(key));
    if (unsupported.length > 0) {
      throw new Error(`Unsupported ${field}.${id} fields: ${unsupported.join(', ')}. Use name, wireApi, baseUrl, envKey, apiKey, headers and model.`);
    }
    const builtin = BUILTIN_MODEL_PROVIDERS[id];

    let wireApi: ModelWireApi = builtin?.wireApi ?? 'openai-chat';
    if (raw.wireApi !== undefined) {
      if (typeof raw.wireApi !== 'string' || !VALID_WIRE_APIS.has(raw.wireApi as ModelWireApi)) {
        throw new Error(`${field}.${id}.wireApi must be "anthropic", "openai-chat" or "openai-responses".`);
      }
      wireApi = raw.wireApi as ModelWireApi;
    }

    let name = builtin?.name ?? id;
    if (raw.name !== undefined) {
      if (!singleLine(raw.name, 120)) throw new Error(`${field}.${id}.name must be a nonempty single-line string of at most 120 characters.`);
      name = (raw.name as string).trim();
    }

    let baseUrl = builtin?.baseUrl;
    if (raw.baseUrl !== undefined) {
      if (!singleLine(raw.baseUrl, 2000)) throw new Error(`${field}.${id}.baseUrl must be a valid HTTP or HTTPS URL.`);
      const candidate = (raw.baseUrl as string).trim();
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(candidate);
      } catch {
        throw new Error(`${field}.${id}.baseUrl "${candidate}" is not a valid URL.`);
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`${field}.${id}.baseUrl must start with http:// or https://.`);
      }
      baseUrl = candidate;
    }
    if (!baseUrl && wireApi !== 'anthropic') {
      throw new Error(`${field}.${id}.baseUrl is required when wireApi is "${wireApi}".`);
    }

    let envKey = builtin?.envKey;
    if (raw.envKey !== undefined) {
      if (typeof raw.envKey !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(raw.envKey)) {
        throw new Error(`${field}.${id}.envKey must be a valid environment variable name (e.g. "DEEPSEEK_API_KEY").`);
      }
      envKey = raw.envKey;
    }

    let apiKey: string | undefined;
    if (raw.apiKey !== undefined) {
      if (!singleLine(raw.apiKey, 4000)) {
        throw new Error(`${field}.${id}.apiKey must be a nonempty string without control characters.`);
      }
      apiKey = (raw.apiKey as string).trim();
    }

    let headers: Record<string, string> | undefined;
    if (raw.headers !== undefined) {
      if (!raw.headers || typeof raw.headers !== 'object' || Array.isArray(raw.headers)) {
        throw new Error(`${field}.${id}.headers must map HTTP header names to string values.`);
      }
      const headerEntries = Object.entries(raw.headers);
      if (headerEntries.length > 30) throw new Error(`${field}.${id}.headers must contain at most 30 entries.`);
      headers = {};
      for (const [hKey, hVal] of headerEntries) {
        if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(hKey)) {
          throw new Error(`${field}.${id}.headers["${hKey}"] is not a valid HTTP header name.`);
        }
        // biome-ignore lint/suspicious/noControlCharactersInRegex: HTTP header values must not contain CR/LF/NUL.
        if (typeof hVal !== 'string' || hVal.length > 8000 || /[\x00-\x1f\x7f]/.test(hVal)) {
          throw new Error(`${field}.${id}.headers["${hKey}"] must be a string without control characters.`);
        }
        headers[hKey] = hVal;
      }
    }

    let model = builtin?.model;
    if (raw.model !== undefined) {
      if (!singleLine(raw.model, 200)) {
        throw new Error(`${field}.${id}.model must be a nonempty model ID of at most 200 characters.`);
      }
      model = (raw.model as string).trim();
    }

    merged[id] = {
      id,
      name,
      wireApi,
      ...(baseUrl ? { baseUrl } : {}),
      ...(envKey ? { envKey } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      ...(model ? { model } : {}),
    };
  }

  return merged;
}
