import type { AcpProfile } from './contracts.js';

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
