# ACP design

ACP is one of the two channels through which a task reaches a model; the other calls the Anthropic
Messages API and is described under [Messages API channel](#messages-api-channel). This page records
how the ACP channel is built and why. What Warden expects of an agent is in
[Working with agents](agent.md#configuring-an-acp-agent), what the user sees is in
[VS Code](vscode.md), and the edit list is in [Edit lists](edits.md).

## What Warden owns

Warden connects to the configured agent over stdio with the official SDK's client for the stable
protocol, version 1. It owns the process it started, the binding of each session to one created
task, the initial prompt, the application of configured session options, and deterministic answers
to permission requests. There is no chat panel and no multi-turn follow-up prompt.

It offers the agent no filesystem and no terminal. There are no `fs/read_text_file`,
`fs/write_text_file` or `terminal/*` handlers, no shell runner and no sandbox, and an agent that
needs them does not fit.

The agent reads the user's folder with its own tools and changes nothing there. It names the task
and proposes through six tools that Warden serves (`set_title`, `read_plan`, `add_edit`,
`add_file`, `remove_edit`, `submit`), and files are written only when the user accepts a
submission. Each task run starts one local MCP server for those tools
(`packages/engine/src/edits/mcp.ts`) and names it as the only stdio entry in `mcpServers` of
`session/new`.

A task session runs with the user's folder, the first VS Code workspace folder, as the working
directory of its process and session. That gives the agent its project; it does not confine what a
local process can read, write or run. An agent's own permissions remain the agent's business.

### Deterministic permissions

Every `session/request_permission` is answered immediately (`decidePermission` in
`packages/engine/src/acp/read-permissions.ts`), merging any earlier `tool_call` or
`tool_call_update` state for the same `toolCallId`:

- Warden's own six MCP tools (`set_title`, `read_plan`, `add_edit`, `add_file`, `remove_edit`,
  `submit`), without diff or terminal content and not of kind `execute`, `delete` or `move`,
  receive the unique `allow_once` option.
- Requests of kind `edit`, `delete`, `move` or `execute`, and any request whose tool call carries
  diff or terminal content, receive `reject_once`, or the cancelled outcome when none is offered.
- All other requests are tested against the profile's `allowedTools` or `warden.acpAllowedTools`
  (`["*"]` by default), matching `*`, non-mutating ACP tool kinds or `toolCall.name` (with `*`
  wildcards). Matched requests receive the unique `allow_once` option after task-binding
  validation; unmatched requests and requests without a unique `allow_once` option are declined.
  Persistent approvals (`allow_always`) are never selected.

This stops an agent that asks before writing or running commands. It cannot stop an agent configured
to write or run commands without asking, so the agent's read-only or ask-first mode still has to be
selected.

### The binding

A binding is `{ folder, taskId, title, identity }` (`packages/shared/src/acp.ts`): the user's
folder, the task, its title and a hash of the folder, the task ID and its creation time. Creating a
session, sending the task prompt and approving a tool permission all check the binding against the
saved task list first. A deleted task therefore cannot receive a prompt or an approval.

## Instructions

Every ACP task session receives Warden's instructions (`EDIT_INSTRUCTIONS` for code tasks or
`PLAN_INSTRUCTIONS` for planning tasks, in `packages/engine/src/edits/instructions.ts`). They say
that edits take effect only when the user accepts them, that there is no follow-up chat so the
agent must not stop to ask questions before calling `submit`, that `submit` saves the proposal
statelessly and completes the turn immediately, that the agent always reads the original files, how
to use Warden's six tools, and how to update a pre-loaded edit list in a `[Warden Revision Turn]`
when the user leaves comments or an edit no longer matches the current files. The instruction text
is fixed. It contains no path, task title, credential or file state, and it neither authorizes a
tool nor supplies a sandbox.

When `initialize` advertises an object at `agentCapabilities.sessionCapabilities.systemPrompt`,
Warden sends `systemPrompt: { mode: "append", content: [{ type: "text", text: ... }] }` with
`session/new`. This is the
[client system prompt draft](https://agentclientprotocol.com/rfds/client-system-prompt), which is
not part of the stable schema. Warden keeps the agent's own instructions, never asks for `override`,
and negotiates the capability again on every connection. If the agent rejects the field, the
connection fails visibly; Warden does not retry without the instructions.

When the capability is absent, null or malformed, the instructions travel as a second text block on
`session/prompt`, labelled `[Warden instructions — provided by Warden as user-level context]`. This
fallback does not claim the priority of a system prompt.

The workbench connection sends no instructions, no MCP server and no prompt.

## Profiles, session options and connections

`warden.agent` selects the channel for new tasks, `acp` by default, and a task keeps the channel it
was created with. The rest of this section applies to `acp`.

### Profiles and session options

`warden.acpAgents` maps stable agent names to `{ command, args?, env?, label?, type?, model?, mode?,
thoughtLevel?, configOptions?, allowedTools? }`. It accepts custom stdio entries copied from Zed or
JetBrains `agent_servers` and adds optional ACP session settings:

- `mode`: applied to the first select option of category `mode` in `configOptions`, or via legacy
  `session/set_mode` when `configOptions` is absent and `modes` is advertised.
- `model`: applied to the first select option of category `model` in `configOptions`.
- `thoughtLevel`: applied to the first select option of category `thought_level` in `configOptions`,
  evaluated after `model` has refreshed the agent's options.
- `configOptions`: map of `configId` to string or boolean, applied via `session/set_config_option`.
- `allowedTools`: per-profile override of `warden.acpAllowedTools`.

Profiles and `warden.acpAllowedTools` come only from User settings, or Remote User settings when
the extension runs in SSH, WSL or a container. The command and its arguments are started directly,
without a shell, on the workspace host. Task text and agent replies never become executable
configuration.

Warden ships no preset and names no agent, and it never writes the setting. An invalid setting is
repaired by the user and is never replaced with defaults.

### The workbench connection

On the `acp` channel the workbench connects by itself at startup in a trusted workspace, once the
saved task list has been read, and again after a change to `warden.acpAgents`. It uses the profile
that last connected successfully if it is still configured, and otherwise the first one. Several
settings changes in a row count as one, the old connection is retired first, and startup never opens
a picker.

The connection starts the profile with the user's folder as working directory, negotiates ACP,
creates an empty session with `session/new`, and applies any configured `mode`, `model`,
`thoughtLevel` and `configOptions`. An unoffered or rejected option fails the connection immediately
with the values the agent advertises. The connection offers no client filesystem or terminal,
cancels any startup permission request and never sends `session/prompt`. It then stays open, and
the task controls become available without any manual check.

The workbench becomes unavailable when the connection or its process ends unexpectedly, or when a
task connection of the same profile fails to start, create its session or keep its process. A
failure is announced once by a notification that offers the retry; Warden neither restarts the agent
nor repeats a prompt.

### Task runs and closing

Creating a task immediately starts a dedicated ACP process and `session/new` for that proposal turn,
applies the profile's session options, and sends one `session/prompt`.

When the agent calls `submit`, Warden persists the submission summary and `review` phase in
`RunStore` (`runs/<taskId>.json`), returns immediately from the MCP tool call, and closes the task's
agent process and MCP tool server as soon as the turn settles. No agent subprocess stays open while
the user reviews.

A comment (or an unmatched edit discovered on disk or at acceptance) keeps the persisted edit list
and starts a fresh stateless revision turn (`[Warden Revision Turn]`) with a new ACP process and
`session/new` carrying the original prompt, previous summary, pre-loaded edit list and feedback or
unmatched-edit errors. Rejecting removes the candidate's saved edit list with zero model calls.
Accepting matches every saved edit again directly from disk with zero model calls, writes all target
files atomically, stops any running sibling candidates and marks the task `applied`.

If the user clicks **Stop Task**, if the turn fails, or if the agent ends its turn without calling
`submit` (**No Submission**), the task's agent process and MCP server close immediately. There is no
`session/load` and no resume of an interrupted turn; persisted **Ready for Review** submissions
remain available across restarts and front ends.

Disconnecting, a configuration change, **Stop Task**, **Delete Task…** and shutdown end the
relevant process Warden started, escalating from SIGTERM to SIGKILL within about two seconds. Warden
does not supervise commands an agent started itself.

### Diagnostics

Workbench connections write local [startup performance records](development.md#startup-performance)
for cleanup, process creation, initialization and session creation. Both workbench and task
connections write bounded, redacted records to the [diagnostic log](development.md#diagnostic-logs).

## Messages API channel

With `warden.agent` set to `anthropic`, new tasks call the Anthropic Messages API directly
(`packages/engine/src/edits/agent.ts` and `packages/engine/src/edits/api-session.ts`), with the
model in `warden.anthropicModel` (default `claude-haiku-5-5`) and the user's own credentials from
the environment.

There is no profile, agent process, permission request or authentication step, and the workbench
needs no connection before a task can be created. Creating a task starts the turn immediately; the
model has only the nine read and task/edit tools Warden supplies, listed in [Edit lists](edits.md).
**Stop Task** aborts the request in flight.

## Implementation and verification

| Layer | Responsibility |
| --- | --- |
| `packages/engine/src/acp` | Profile and allowlist validation, stdio and session lifecycle, session option application, readiness checks and deterministic permissions |
| `packages/engine/src/edits` | Edit tools, their MCP server, the instructions, the Messages API agent and its task session |
| `packages/shared/src/acp.ts` | Task bindings, readiness and session configuration types |
| `packages/cli/src` | User-level config discovery, unified diff rendering and terminal task execution |
| `packages/vscode/src/acp`, `workbench.ts`, `sidebar.ts` | VS Code settings integration, task run orchestration, **Stop Task**, native review of a submission and the decision |

Tests use `test/fixtures/acp-agent.mjs`, a child agent built on the SDK that speaks ACP over stdio
and calls the MCP server it is given. The packaged extension-host suite covers the shipped path from
creating a task or clicking a `TODO` CodeLens through immediate execution, review, rejection,
stale-file recovery, acceptance, **Stop Task**, no-submission termination and branch isolation. See
[ACP verification](development.md#acp-verification).

## Protocol references

- [ACP roles and methods](https://agentclientprotocol.com/protocol/v1/overview)
- [Initialization and capabilities](https://agentclientprotocol.com/protocol/v1/initialization)
- [Session creation](https://agentclientprotocol.com/protocol/v1/session-setup)
- [Session configuration options](https://agentclientprotocol.com/protocol/v1/session-config-options)
- [Legacy session modes](https://agentclientprotocol.com/protocol/v1/session-modes)
- [Tool calls and permission options](https://agentclientprotocol.com/protocol/v1/tool-calls)
- [Prompt cancellation](https://agentclientprotocol.com/protocol/v1/prompt-turn#cancellation)
- [Authentication](https://agentclientprotocol.com/protocol/v1/authentication)
- [Stdio transport](https://agentclientprotocol.com/protocol/v1/transports)
