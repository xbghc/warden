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

export interface MultiRunSlot {
  /** Named profile ID in `warden.acpAgents`, or `"anthropic"` for the Messages API channel. */
  agent: string;
  /** Optional candidate tab label; derived from `agent` with automatic numbering when omitted. */
  label?: string;
  /** Optional extra instructions appended to the task prompt for this candidate slot. */
  prompt?: string;
  /** Optional Anthropic model ID when `agent` is `"anthropic"`. */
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
