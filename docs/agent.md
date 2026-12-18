# Working with agents

In Warden the agent proposes and the user applies. The agent reads the user's files, builds an
[edit list](edits.md) and submits it; it does not write files, run tests or run commands. The
instructions Warden gives every agent say so, and each channel enforces as much of it as it can.

## Channels

| | `acp` | `anthropic` |
| --- | --- | --- |
| Model reached through | An ACP agent process configured in `warden.acpAgents` | The Anthropic Messages API, called by Warden |
| Tools the model has | The agent's own, plus Warden's four edit tools over MCP | Seven supplied by Warden: read, list, search and the four edit tools |
| Can the model write or run commands | Only if the agent does so without asking; requests are declined | No such tool exists |
| How long `submit` may wait | Until the agent's MCP tool timeout | Without limit |
| Conversation after a reload | Resumed when the agent supports loading sessions | Transcript kept; the model starts a fresh context |
| Credentials | The agent's own | The SDK's default lookup in the extension host environment |

Choose the channel in `warden.agent`. A task keeps the channel it was created with.

## What an ACP agent must support

- ACP over stdio, with `session/new` in a working directory. Warden passes the user's folder.
- Stdio MCP servers named in `session/new`. Without them the agent never sees the edit tools and can
  only chat.
- A mode in which it asks before writing or running commands, or does neither. Warden declines
  those requests; it cannot stop an agent that does not ask.
- A tool-call timeout long enough for a person to review. `submit` returns only when the user
  decides. If the agent gives up first, the submission is withdrawn and the edit list is kept.

Warden appends its instructions as the session's system prompt. For an agent without that
capability it adds them to each message as visible text marked as provided by Warden.
The instructions name the four edit tools as the only way to change anything and forbid the agent's
own write tools and commands, including when the request says to implement or fix something. They
are advice to a model, not enforcement: an agent that writes without asking can still ignore them.

An agent reaches the edit tools by starting the relay named in `mcpServers` when the session opens or
is loaded. Warden logs `edits.mcp.connected`, `edits.mcp.initialized` with the agent's MCP client name,
and `edits.mcp.tools_listed` in **Output → Warden**. If a turn starts while the relay is not connected,
Warden warns once for that conversation and logs `edits.mcp.unconnected`: the agent was offered the
tools and did not take them, so it can read but cannot propose. A relay that cannot reach Warden
exits with the reason on its stderr, prefixed `warden edit tools:`.

Checked on Linux on 2026-12-18 through Warden's own session and tool-server code, outside VS Code:
`@agentclientprotocol/codex-acp` 2.5.0 with Codex CLI 0.167.0, and `agy acp`. Both connected the relay
at `session/new`, started by Node and by VS Code's Electron binary, and at `session/load` with a new
socket, started by Node; both proposed and submitted through the tools.

## Permissions on the ACP channel

Warden answers the agent's permission requests in this order.

1. A request to edit, delete, move or execute, or one carrying a diff or terminal content, gets the
   offered one-time rejection, or is cancelled when none is offered. The user is not asked.
2. With `warden.acpAutoApproveReads` on, a request to read explicit existing files inside the user's
   folder gets the offered one-time approval. Directory reads, searches, missing files, paths
   outside the folder, known credential names, hard links and ambiguous requests are not approved
   this way. Persistent options are never selected automatically.
3. Everything else is shown in Task Chat for the user to choose.

## Connection and processes

Warden connects to the configured ACP agent at startup and after profile changes, with an empty
session and no prompt. The workbench appears once that succeeds. Each task conversation has its own
connection and process, started in the user's folder when its chat opens. Reopening Warden resumes
no work. **Configure ACP → Agent Processes** lists and ends the processes this window started.
Accepting a task's submission closes its session; ending a process withdraws a waiting submission.

Setup, presets and custom profiles are described in [VS Code](vscode.md#acp-agent-configuration);
the protocol details are in the [ACP design](acp-design.md).

## Trying the Messages API agent in a terminal

```sh
node --import tsx scripts/edit-agent.ts <folder> [model]
```

The script runs the same loop and tools as the `anthropic` channel and asks for the decision on
each submission in the terminal.
