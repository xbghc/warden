import {
  configCandidates,
  loadUserConfig,
  parseJsonc,
  resolveAcpProfileFromConfig,
  resolveApiTargetFromConfig,
  resolveModelProviderFromConfig,
  resolveMultiRunCandidateSpecs,
  type LoadUserConfigOptions,
  type UserAgentChannel,
  type UserConfig,
} from '@warden/engine';

export type CliAgentChannel = UserAgentChannel;
export type CliConfig = UserConfig;
export type LoadCliConfigOptions = LoadUserConfigOptions;

export { configCandidates, parseJsonc, resolveApiTargetFromConfig, resolveModelProviderFromConfig, resolveMultiRunCandidateSpecs };

export const loadCliConfig = loadUserConfig;
export const resolveAcpProfile = resolveAcpProfileFromConfig;
