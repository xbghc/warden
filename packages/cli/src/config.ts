import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseAcpProfiles, parseAllowedTools, parseMultiRunAgents } from '@warden/engine';
import type { AcpProfile, MultiRunSlot } from '@warden/engine';

export type CliAgentChannel = 'acp' | 'anthropic';

export interface CliConfig {
  /** Absolute path of the loaded user configuration file, or `'defaults'` when none exists. */
  source: string;
  channel: CliAgentChannel;
  defaultProfileId?: string;
  profiles: AcpProfile[];
  allowedTools: string[];
  anthropicModel: string;
  multiRunAgents: MultiRunSlot[];
}

export interface LoadCliConfigOptions {
  configPath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/**
 * Strips `//` and block comments plus trailing commas outside string literals while preserving
 * line numbers so `JSON.parse` errors report exact locations.
 */
export function parseJsonc(text: string): unknown {
  let withoutComments = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      withoutComments += ch;
      if (ch === '\\' && i + 1 < text.length) {
        withoutComments += text[++i]!;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) withoutComments += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 1;
          closed = true;
          break;
        }
        if (text[i] === '\n') withoutComments += '\n';
        i++;
      }
      if (!closed) throw new SyntaxError('Unterminated block comment in configuration JSON.');
      continue;
    }
    withoutComments += ch;
  }

  let cleaned = '';
  inString = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]!;
    if (inString) {
      cleaned += ch;
      if (ch === '\\' && i + 1 < withoutComments.length) {
        cleaned += withoutComments[++i]!;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let lookahead = i + 1;
      while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead]!)) lookahead++;
      const next = withoutComments[lookahead];
      if (next === '}' || next === ']') continue;
    }
    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

type Candidate = { file: string; kind: 'warden' | 'vscode' };

function dedupeCandidates(items: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const item of items) {
    const resolved = path.resolve(item.file);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push({ file: resolved, kind: item.kind });
  }
  return out;
}

/**
 * Executable commands, agent channels, session options and tool approvals come only from user-level
 * configuration — never from a project folder's own files.
 */
export function configCandidates(options: LoadCliConfigOptions = {}): Candidate[] {
  const home = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const appData = env.APPDATA?.trim();

  const items: Candidate[] = [];
  if (xdg) {
    items.push({ file: path.join(xdg, 'warden', 'config.json'), kind: 'warden' });
    items.push({ file: path.join(xdg, 'warden', 'config.jsonc'), kind: 'warden' });
  }
  items.push({ file: path.join(home, '.config', 'warden', 'config.json'), kind: 'warden' });
  items.push({ file: path.join(home, '.config', 'warden', 'config.jsonc'), kind: 'warden' });
  if (platform === 'win32' && appData) {
    items.push({ file: path.join(appData, 'warden', 'config.json'), kind: 'warden' });
    items.push({ file: path.join(appData, 'warden', 'config.jsonc'), kind: 'warden' });
  }

  if (platform === 'darwin') {
    items.push({ file: path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json'), kind: 'vscode' });
  } else if (platform === 'win32' && appData) {
    items.push({ file: path.join(appData, 'Code', 'User', 'settings.json'), kind: 'vscode' });
  } else {
    if (xdg) items.push({ file: path.join(xdg, 'Code', 'User', 'settings.json'), kind: 'vscode' });
    items.push({ file: path.join(home, '.config', 'Code', 'User', 'settings.json'), kind: 'vscode' });
  }
  items.push({ file: path.join(home, '.vscode-server', 'data', 'Machine', 'settings.json'), kind: 'vscode' });
  return dedupeCandidates(items);
}

const allowedWardenKeys = new Set([
  '$schema',
  'agent',
  'defaultAcpAgent',
  'acpAgents',
  'acpAllowedTools',
  'anthropicModel',
  'multiRunAgents',
  'warden.agent',
  'warden.defaultAcpAgent',
  'warden.acpAgents',
  'warden.acpAllowedTools',
  'warden.anthropicModel',
  'warden.multiRunAgents',
]);

function normalizeConfigObject(value: unknown, source: string, kind: 'warden' | 'vscode'): CliConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Configuration in ${source} must be a JSON object.`);
  }
  const raw = value as Record<string, unknown>;
  if (kind === 'warden') {
    const unknown = Object.keys(raw).filter((key) => !allowedWardenKeys.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `Unsupported configuration keys in ${source}: ${unknown.join(', ')}. Use agent, defaultAcpAgent, acpAgents, acpAllowedTools, anthropicModel and multiRunAgents.`,
      );
    }
  }

  const pick = (shortKey: string, vscodeKey: string) => (kind === 'warden' && raw[shortKey] !== undefined ? raw[shortKey] : raw[vscodeKey]);

  const rawAgent = pick('agent', 'warden.agent');
  if (rawAgent !== undefined && rawAgent !== 'acp' && rawAgent !== 'anthropic') {
    throw new Error(`Invalid agent channel "${String(rawAgent)}" in ${source}. Expected "acp" or "anthropic".`);
  }
  const channel: CliAgentChannel = rawAgent === 'anthropic' ? 'anthropic' : 'acp';

  const rawProfiles = pick('acpAgents', 'warden.acpAgents');
  const profiles = parseAcpProfiles(rawProfiles);

  const rawAllowed = pick('acpAllowedTools', 'warden.acpAllowedTools');
  const allowedTools = rawAllowed === undefined ? ['*'] : parseAllowedTools(rawAllowed);

  const rawDefaultProfile = pick('defaultAcpAgent', 'warden.defaultAcpAgent');
  let defaultProfileId: string | undefined;
  if (rawDefaultProfile !== undefined) {
    if (typeof rawDefaultProfile !== 'string' || !rawDefaultProfile.trim() || rawDefaultProfile.length > 100) {
      throw new Error(`defaultAcpAgent in ${source} must be a nonempty profile name.`);
    }
    defaultProfileId = rawDefaultProfile.trim();
  }

  const rawModel = pick('anthropicModel', 'warden.anthropicModel');
  let anthropicModel = 'claude-haiku-5-5';
  if (rawModel !== undefined) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Model identifiers are sent over HTTP headers/payloads.
    if (typeof rawModel !== 'string' || !rawModel.trim() || rawModel.length > 200 || /[\x00-\x1f\x7f]/.test(rawModel)) {
      throw new Error(`anthropicModel in ${source} must be a nonempty model ID.`);
    }
    anthropicModel = rawModel.trim();
  }

  const rawMultiRun = pick('multiRunAgents', 'warden.multiRunAgents');
  const multiRunAgents = parseMultiRunAgents(rawMultiRun, kind === 'warden' ? 'multiRunAgents' : 'warden.multiRunAgents');

  return {
    source,
    channel,
    ...(defaultProfileId ? { defaultProfileId } : {}),
    profiles,
    allowedTools,
    anthropicModel,
    multiRunAgents,
  };
}

export async function loadCliConfig(options: LoadCliConfigOptions = {}): Promise<CliConfig> {
  if (options.configPath !== undefined) {
    const file = path.resolve(options.configPath);
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error(`Configuration file not found: ${file}`);
      throw error;
    });
    let parsed: unknown;
    try {
      parsed = parseJsonc(text);
    } catch (error) {
      throw new Error(`Invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return normalizeConfigObject(parsed, file, 'warden');
  }

  for (const candidate of configCandidates(options)) {
    const text = await readFile(candidate.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (text === undefined) continue;
    let parsed: unknown;
    try {
      parsed = parseJsonc(text);
    } catch (error) {
      if (candidate.kind === 'vscode') continue;
      throw new Error(`Invalid JSON in ${candidate.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (candidate.kind === 'vscode') {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      const hasWardenKeys = Object.keys(obj).some((key) => key.startsWith('warden.'));
      if (!hasWardenKeys) continue;
    }
    return normalizeConfigObject(parsed, candidate.file, candidate.kind);
  }

  return {
    source: 'defaults',
    channel: 'acp',
    profiles: [],
    allowedTools: ['*'],
    anthropicModel: 'claude-haiku-5-5',
    multiRunAgents: [],
  };
}

export function resolveAcpProfile(config: CliConfig, requestedId?: string): AcpProfile {
  if (config.profiles.length === 0) {
    const hint =
      config.source === 'defaults'
        ? 'Create ~/.config/warden/config.json with an "acpAgents" entry (or configure warden.acpAgents in VS Code User settings).'
        : `Add at least one agent entry to "acpAgents" in ${config.source}.`;
    throw new Error(`No ACP agent is configured. ${hint}`);
  }
  const targetId = requestedId ?? config.defaultProfileId;
  if (!targetId) return config.profiles[0]!;
  const found = config.profiles.find((profile) => profile.id === targetId);
  if (!found) {
    const available = config.profiles.map((profile) => profile.id).join(', ');
    throw new Error(`ACP agent profile "${targetId}" was not found (configured: ${available}).`);
  }
  return found;
}
