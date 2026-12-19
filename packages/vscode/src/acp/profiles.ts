import type { AcpProfile } from './contracts.js';

/** Executable profiles come only from user settings, never from conversation content. */
export function parseAcpProfiles(value: unknown): AcpProfile[] {
  if (value === undefined) return [];
  if (!value || typeof value !== 'object') throw new Error('warden.acpAgents must be an object of named agents or a legacy profile array.');
  const legacy = Array.isArray(value);
  const entries: [string | undefined, unknown][] = legacy ? value.map((entry) => [undefined, entry]) : Object.entries(value);
  if (entries.length > 40) throw new Error('warden.acpAgents must contain no more than 40 profiles.');
  const ids = new Set<string>();
  const text = (v: unknown, max: number) => typeof v === 'string' && v.length <= max && !v.includes('\0');
  return entries.map(([name, entry]) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid agent profile.');
    const p = entry as Record<string, unknown>;
    if (!legacy) {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Agent names appear in UI and diagnostic logs.
      if (!name?.trim() || name.length > 100 || /[\x00-\x1f\x7f]/.test(name))
        throw new Error('Agent names must be nonempty, at most 100 characters and contain no control characters.');
      const unsupported = Object.keys(p).filter((key) => !['label', 'command', 'args', 'env', 'type'].includes(key));
      if (unsupported.length)
        throw new Error(`Unsupported agent settings: ${unsupported.join(', ')}. Use command, args and env; client-specific options are not supported.`);
      if (p.type !== undefined && p.type !== 'custom') throw new Error('Only custom stdio ACP agents are supported.');
    }
    const id = name ?? p.id;
    const label = legacy || p.label !== undefined ? p.label : name;
    if (!text(id, 100) || (legacy && !/^[a-zA-Z0-9_-]+$/.test(id as string)) || ids.has(id as string))
      throw new Error('Agent IDs must be unique and contain only letters, numbers, underscores and hyphens.');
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
    ids.add(id as string);
    return {
      id: id as string,
      label: label as string,
      command: p.command as string,
      args: (p.args as string[] | undefined) ?? [],
      ...(p.env === undefined ? {} : { env: p.env as Record<string, string> }),
    };
  });
}
