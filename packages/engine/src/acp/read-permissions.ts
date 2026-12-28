import type { RequestPermissionRequest, ToolCallUpdate } from '@agentclientprotocol/sdk';

const mutating = new Set(['edit', 'delete', 'move', 'execute']);
const nonMutatingKinds = new Set(['read', 'search', 'think', 'fetch', 'switch_mode', 'other']);
const ownToolName = /^(?:(?:mcp__)?warden(?:__|\/|:|\.))?(?:add_edit|add_file|remove_edit|submit|set_title|read_plan)$/;
const ownToolTitle = /^(?:mcp__)?warden(?:\s*[:/.]\s*|__)(?:add_edit|add_file|remove_edit|submit|set_title|read_plan)$/;

export type PermissionOutcome = { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string };
export type PermissionDecision = {
  decision: 'own_tool' | 'allowed' | 'declined_mutation' | 'declined';
  outcome: PermissionOutcome;
};

/**
 * Merges an earlier `tool_call` / `tool_call_update` record with a `ToolCallUpdate` permission
 * delta so omitted fields (`kind`, `name`, `title`, or prior `diff`/`terminal` content) cannot
 * hide a mutating or command request during `session/request_permission`.
 */
export function mergeToolCallUpdate(prior: ToolCallUpdate | undefined, delta: ToolCallUpdate): ToolCallUpdate {
  if (!prior) return { ...delta };
  const mergedContent = prior.content && delta.content ? [...prior.content, ...delta.content] : (delta.content ?? prior.content);
  return {
    ...prior,
    ...delta,
    ...(delta.kind !== undefined && delta.kind !== null ? { kind: delta.kind } : prior.kind !== undefined ? { kind: prior.kind } : {}),
    ...(delta.name !== undefined && delta.name !== null ? { name: delta.name } : prior.name !== undefined ? { name: prior.name } : {}),
    ...(delta.title !== undefined && delta.title !== null ? { title: delta.title } : prior.title !== undefined ? { title: prior.title } : {}),
    ...(delta.locations !== undefined && delta.locations !== null
      ? { locations: delta.locations }
      : prior.locations !== undefined
        ? { locations: prior.locations }
        : {}),
    ...(mergedContent !== undefined ? { content: mergedContent } : {}),
  };
}

function declineChoice(request: RequestPermissionRequest): PermissionOutcome {
  const reject = request.options.find((option) => option.kind === 'reject_once' && !!option.optionId);
  return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' };
}

/** Never select a persistent option (`allow_always`) or guess between ambiguous allow choices. */
function uniqueAllowOnce(request: RequestPermissionRequest): string | undefined {
  const choices = request.options.filter((option) => option.kind === 'allow_once' && !!option.optionId);
  if (choices.length !== 1) return undefined;
  const optionId = choices[0]!.optionId;
  return request.options.filter((option) => option.optionId === optionId).length === 1 ? optionId : undefined;
}

function hasMutationContent(tool: ToolCallUpdate): boolean {
  return tool.content?.some((item) => item.type === 'diff' || item.type === 'terminal') === true;
}

function isWardenEditTool(tool: ToolCallUpdate): boolean {
  if (hasMutationContent(tool) || tool.kind === 'execute' || tool.kind === 'delete' || tool.kind === 'move') return false;
  if (typeof tool.name === 'string' && tool.name.length > 0) return ownToolName.test(tool.name);
  if (Array.isArray(tool.locations) && tool.locations.length > 0) return false;
  return typeof tool.title === 'string' && ownToolTitle.test(tool.title.trim());
}

/**
 * With edit lists the user's files change only through an accepted submission, so the agent's
 * own writes and commands are declined when it asks. Returns the response to send, or nothing
 * when the request is not such an operation. This cannot stop an agent that does not ask.
 */
export function declineMutation(request: RequestPermissionRequest): PermissionOutcome | undefined {
  const tool = request.toolCall;
  if (isWardenEditTool(tool)) return undefined;
  if (!hasMutationContent(tool) && !(tool.kind && mutating.has(tool.kind))) return undefined;
  return declineChoice(request);
}

function matchesPattern(pattern: string, candidate: string): boolean {
  if (pattern === '*') return true;
  const expression = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return expression.test(candidate);
}

export function toolMatchesAllowlist(tool: ToolCallUpdate, allowedTools: readonly string[]): boolean {
  if (hasMutationContent(tool) || !tool.kind || !nonMutatingKinds.has(tool.kind)) return false;
  const candidates = [tool.name, tool.kind].filter((value): value is string => typeof value === 'string' && value.length > 0);
  if (candidates.length === 0) return false;
  for (const raw of allowedTools) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern === '*') return true;
    if (candidates.some((candidate) => matchesPattern(pattern, candidate))) return true;
  }
  return false;
}

/**
 * Answers every ACP permission request without interactive UI:
 * 1. Warden's own six MCP tools are approved once.
 * 2. Mutating and command operations (`edit`, `delete`, `move`, `execute`, diff/terminal) are declined.
 * 3. Other non-mutating tools are approved once when matched by `allowedTools` (default `["*"]`), and declined otherwise.
 */
export function decidePermission(request: RequestPermissionRequest, allowedTools: readonly string[]): PermissionDecision {
  const tool = request.toolCall;
  if (isWardenEditTool(tool)) {
    const allow = uniqueAllowOnce(request);
    return allow ? { decision: 'own_tool', outcome: { outcome: 'selected', optionId: allow } } : { decision: 'declined', outcome: declineChoice(request) };
  }
  const declined = declineMutation(request);
  if (declined) return { decision: 'declined_mutation', outcome: declined };
  if (toolMatchesAllowlist(tool, allowedTools)) {
    const allow = uniqueAllowOnce(request);
    if (allow) return { decision: 'allowed', outcome: { outcome: 'selected', optionId: allow } };
  }
  return { decision: 'declined', outcome: declineChoice(request) };
}
