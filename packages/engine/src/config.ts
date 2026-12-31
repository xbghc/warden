import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AcpProfile, MultiRunSlot } from './acp/contracts.js';
import { parseAcpProfiles, parseAllowedTools, parseMultiRunAgents } from './acp/profiles.js';

export type UserAgentChannel = 'acp' | 'anthropic';

export interface UserConfig {
  /** Absolute path of the loaded user configuration file, or `'defaults'` when none exists. */
  source: string;
  channel: UserAgentChannel;
  defaultProfileId?: string;
  profiles: AcpProfile[];
  allowedTools: string[];
  anthropicModel: string;
  multiRunAgents: MultiRunSlot[];
}

export interface LoadUserConfigOptions {
  configPath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export interface UserConfigSeed {
  agent?: unknown;
  defaultAcpAgent?: unknown;
  anthropicModel?: unknown;
  acpAgents?: unknown;
  acpAllowedTools?: unknown;
  multiRunAgents?: unknown;
}

export type UserConfigCandidate = { file: string; kind: 'warden' | 'vscode' };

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

function dedupeCandidates(items: UserConfigCandidate[]): UserConfigCandidate[] {
  const seen = new Set<string>();
  const out: UserConfigCandidate[] = [];
  for (const item of items) {
    const resolved = path.resolve(item.file);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push({ file: resolved, kind: item.kind });
  }
  return out;
}

function dedupePaths(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const resolved = path.resolve(item);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

/** Primary directory holding Warden's own user-level `config.jsonc` / `config.json`. */
export function wardenConfigDirectory(options: LoadUserConfigOptions = {}): string {
  const env = options.env ?? process.env;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.resolve(xdg, 'warden');
  const home = options.homeDir ?? os.homedir();
  return path.resolve(home, '.config', 'warden');
}

/** Candidate user-level Warden config files (`config.json` / `config.jsonc`), excluding VS Code `settings.json`. */
export function wardenConfigCandidates(options: LoadUserConfigOptions = {}): string[] {
  const home = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const appData = env.APPDATA?.trim();

  if (xdg) {
    return dedupePaths([path.join(xdg, 'warden', 'config.json'), path.join(xdg, 'warden', 'config.jsonc')]);
  }

  const items: string[] = [path.join(home, '.config', 'warden', 'config.json'), path.join(home, '.config', 'warden', 'config.jsonc')];
  if (platform === 'win32' && appData) {
    items.push(path.join(appData, 'warden', 'config.json'));
    items.push(path.join(appData, 'warden', 'config.jsonc'));
  }
  return dedupePaths(items);
}

/**
 * Executable commands, agent channels, session options and tool approvals come only from user-level
 * configuration — never from a project folder's own files.
 */
export function configCandidates(options: LoadUserConfigOptions = {}): UserConfigCandidate[] {
  const home = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const appData = env.APPDATA?.trim();

  const items: UserConfigCandidate[] = wardenConfigCandidates(options).map((file) => ({ file, kind: 'warden' as const }));

  if (xdg) {
    items.push({ file: path.join(xdg, 'Code', 'User', 'settings.json'), kind: 'vscode' });
    return dedupeCandidates(items);
  }

  if (platform === 'darwin') {
    items.push({ file: path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json'), kind: 'vscode' });
  } else if (platform === 'win32' && appData) {
    items.push({ file: path.join(appData, 'Code', 'User', 'settings.json'), kind: 'vscode' });
  } else {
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

export function normalizeUserConfigObject(value: unknown, source: string, kind: 'warden' | 'vscode'): UserConfig {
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
  const channel: UserAgentChannel = rawAgent === 'anthropic' ? 'anthropic' : 'acp';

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

export function defaultUserConfig(): UserConfig {
  return {
    source: 'defaults',
    channel: 'acp',
    profiles: [],
    allowedTools: ['*'],
    anthropicModel: 'claude-haiku-5-5',
    multiRunAgents: [],
  };
}

/**
 * Synchronously loads Warden's own user config file (`config.json` / `config.jsonc`) when one
 * exists on disk, or returns `undefined` when no Warden config file has been created yet.
 * Throws when a Warden config file exists and contains invalid JSONC or invalid settings.
 */
export function loadWardenUserConfigSync(options: LoadUserConfigOptions = {}): UserConfig | undefined {
  const candidates = options.configPath !== undefined ? [path.resolve(options.configPath)] : wardenConfigCandidates(options);
  for (const file of candidates) {
    let text: string;
    try {
      const info = statSync(file);
      if (!info.isFile()) continue;
      text = readFileSync(file, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (options.configPath !== undefined) throw new Error(`Configuration file not found: ${file}`);
        continue;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = parseJsonc(text);
    } catch (error) {
      throw new Error(`Invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return normalizeUserConfigObject(parsed, file, 'warden');
  }
  return undefined;
}

export async function loadUserConfig(options: LoadUserConfigOptions = {}): Promise<UserConfig> {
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
    return normalizeUserConfigObject(parsed, file, 'warden');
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
    return normalizeUserConfigObject(parsed, candidate.file, candidate.kind);
  }

  return defaultUserConfig();
}

export function resolveAcpProfileFromConfig(config: UserConfig, requestedId?: string): AcpProfile {
  if (config.profiles.length === 0) {
    const hint =
      config.source === 'defaults'
        ? 'Create ~/.config/warden/config.jsonc with an "acpAgents" entry (or set "agent": "anthropic").'
        : `Add at least one agent entry to "acpAgents" in ${config.source} (or set "agent": "anthropic").`;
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

function indentJsonValue(value: unknown): string {
  const formatted = JSON.stringify(value, null, 2);
  return formatted.replace(/\n/g, '\n  ');
}

/**
 * Generates a self-documented JSONC configuration file containing no agent presets.
 * Carries over any existing user values passed in `seed`.
 */
export function formatUserConfigTemplate(seed: UserConfigSeed = {}): string {
  const agent = seed.agent === 'anthropic' ? 'anthropic' : 'acp';
  const anthropicModel = typeof seed.anthropicModel === 'string' && seed.anthropicModel.trim() ? seed.anthropicModel.trim() : 'claude-haiku-5-5';
  const acpAgents = seed.acpAgents && typeof seed.acpAgents === 'object' && !Array.isArray(seed.acpAgents) ? seed.acpAgents : {};
  const acpAllowedTools = Array.isArray(seed.acpAllowedTools) ? seed.acpAllowedTools : ['*'];
  const multiRunAgents = Array.isArray(seed.multiRunAgents) ? seed.multiRunAgents : [];
  const defaultProfileLine =
    typeof seed.defaultAcpAgent === 'string' && seed.defaultAcpAgent.trim()
      ? `\n  // Default ACP profile key when multiple profiles are configured.\n  "defaultAcpAgent": ${JSON.stringify(seed.defaultAcpAgent.trim())},\n`
      : '';

  return `// Warden user configuration — shared by VS Code, the warden CLI and Neovim.
// Save this file to apply changes immediately.
{
  // Channel for new tasks: "acp" (an ACP agent process) or "anthropic" (Anthropic Messages API).
  "agent": ${JSON.stringify(agent)},

  // Model ID used when "agent" is "anthropic" (reads ANTHROPIC_API_KEY from the environment).
  "anthropicModel": ${JSON.stringify(anthropicModel)},${defaultProfileLine}

  // Named ACP agents. Warden ships no preset; add your own ACP executable or adapter:
  // "my-agent": {
  //   "label": "My ACP Agent",
  //   "command": "/absolute/path/to/acp-agent",
  //   "args": [],
  //   "env": {},
  //   "model": "agent-model-id",
  //   "mode": "agent-mode-id",
  //   "thoughtLevel": "agent-thought-level",
  //   "configOptions": {},
  //   "allowedTools": ["*"]
  // }
  "acpAgents": ${indentJsonValue(acpAgents)},

  // Non-mutating ACP tool names or kinds approved automatically ("*" by default).
  // Write, delete, move and command requests are always declined.
  "acpAllowedTools": ${JSON.stringify(acpAllowedTools)},

  // Parallel candidate slots launched when Multi-Run is toggled on (up to 8):
  // { "agent": "my-agent", "label": "Minimal", "prompt": "Keep the diff minimal." },
  // { "agent": "anthropic", "model": "claude-sonnet-4-6", "label": "Sonnet" }
  "multiRunAgents": ${indentJsonValue(multiRunAgents)}
}
`;
}

/** Returns the existing Warden user config path if present, or the default `config.jsonc` path. */
export function resolveEditableUserConfigPathSync(options: LoadUserConfigOptions = {}): string {
  if (options.configPath !== undefined) return path.resolve(options.configPath);
  for (const candidate of wardenConfigCandidates(options)) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // Ignore inaccessible candidate paths and fall through.
    }
  }
  return path.join(wardenConfigDirectory(options), 'config.jsonc');
}

/**
 * Ensures a user-level Warden configuration file exists on disk without overwriting an existing
 * file, creating `config.jsonc` with a commented template when none exists yet.
 */
export async function ensureUserConfigFile(options: LoadUserConfigOptions = {}, seed?: UserConfigSeed): Promise<{ path: string; created: boolean }> {
  const candidates = options.configPath !== undefined ? [path.resolve(options.configPath)] : wardenConfigCandidates(options);
  for (const candidate of candidates) {
    const info = await stat(candidate).catch(() => undefined);
    if (info?.isFile()) return { path: candidate, created: false };
  }
  const target = options.configPath !== undefined ? path.resolve(options.configPath) : path.join(wardenConfigDirectory(options), 'config.jsonc');
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    await writeFile(target, formatUserConfigTemplate(seed), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return { path: target, created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return { path: target, created: false };
    }
    throw error;
  }
}
