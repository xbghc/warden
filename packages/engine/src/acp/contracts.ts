import type { AcpBinding, DiagnosticLog } from '@warden/shared';
import type { McpServer } from '@agentclientprotocol/sdk';

export interface AcpProfile {
  id: string;
  label: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  model?: string;
  mode?: string;
  thoughtLevel?: string;
  configOptions?: Record<string, string | boolean>;
  allowedTools?: string[];
}

export type ModelWireApi = 'anthropic' | 'openai-chat' | 'openai-responses';

export interface ModelProviderConfig {
  id: string;
  name: string;
  wireApi: ModelWireApi;
  baseUrl?: string;
  envKey?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  model?: string;
}

export interface MultiRunSlot {
  /** Named profile ID in `acpAgents`, or `"anthropic"` for the default Anthropic API provider. */
  agent?: string;
  /** Named API provider ID in `modelProviders` (e.g. `"anthropic"`, `"openai"`, `"deepseek"`). */
  provider?: string;
  /** Optional candidate tab label; derived from `agent` / `provider` with automatic numbering when omitted. */
  label?: string;
  /** Optional extra instructions appended to the task prompt for this candidate slot. */
  prompt?: string;
  /** Optional model ID when targeting an API provider (`provider` or `agent: "anthropic"`). */
  model?: string;
}

/** A live agent process started by this window's Warden. */
export interface AgentProcessInfo {
  pid: number;
  profile: AcpProfile;
  startedAt: string;
}

export interface AcpSessionOptions {
  binding: AcpBinding;
  validate(): Promise<void>;
  /**
   * The edit tools Warden serves to the agent and the instructions for using them. The session
   * runs in the user's folder, and the agent's requests to write files or run commands are declined.
   */
  tools: { instructions: string; mcpServers: McpServer[]; turnStarted(): void };
  allowedTools?(): readonly string[];
  changed(): void;
  sessionTitle?(title: string): void;
  fileActivity?(relativePath: string): void;
  report?(diagnostic: string): void;
  log?: DiagnosticLog;
  connectionFailed?(profile: AcpProfile, message: string): void;
  timeoutMs?: number;
}

/** The SDK's own default. Stored text is truncated separately, so a large tool result or image
 * must not be treated as a broken connection.
 */
export const MAX_ACP_MESSAGE_BYTES = 32 * 1024 * 1024;
