import {
  configCandidates,
  loadUserConfig,
  parseJsonc,
  resolveAcpProfileFromConfig,
  type LoadUserConfigOptions,
  type UserAgentChannel,
  type UserConfig,
} from '@warden/engine';

export type CliAgentChannel = UserAgentChannel;
export type CliConfig = UserConfig;
export type LoadCliConfigOptions = LoadUserConfigOptions;

export { configCandidates, parseJsonc };

export const loadCliConfig = loadUserConfig;
export const resolveAcpProfile = resolveAcpProfileFromConfig;
