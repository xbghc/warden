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

## Configuring an ACP agent

Warden has no code, preset or default for a particular agent. It branches on protocol fields and
negotiated capabilities, never on an agent's name or the text of its errors. This section is
everything Warden starts, sends and expects, so that a profile can be written from this page alone,
by the user or by an agent the user asks to read it. The setting's fields are in
[VS Code](vscode.md#acp-agent-configuration).

### What Warden starts

Warden starts the profile's `command` with its `args`, directly and without a shell, with `env`
laid over the host environment and the user's folder as working directory. One process carries the
workbench connection and each open task conversation has its own.

The command is any executable, so it is also where an agent is fitted to Warden: a launcher that
passes the agent's flags, selects its read-only or ask-first mode, or runs it where the user's
folder cannot be written. Such a launcher must leave the folder readable, the agent's own state
writable and stdio untouched. Warden has tested no particular launcher and supplies none.

### What Warden sends

1. `initialize` with protocol version 1. The client capabilities offer no filesystem and no
   terminal method, and announce boolean config options, notices and context compaction. A task
   conversation also announces the `_meta.terminal_output_delta` display convention.
2. `session/new` with the user's folder as `cwd`. A task conversation names one stdio entry in
   `mcpServers`, the relay to Warden's four edit tools; the workbench connection sends an empty
   list and no prompt. A conversation that a prompt reached, or may have reached, gets
   `session/load` with the same two fields, and only if the agent advertised `loadSession`. One
   that no prompt reached starts a session again, so an agent is never asked to load a session
   that received no prompt.
3. Its instructions, as an appended system prompt when the agent advertises
   `agentCapabilities.sessionCapabilities.systemPrompt`, and otherwise as visible text on each
   message, marked as provided by Warden. They name the four edit tools as the only way to change
   anything and forbid the agent's own write tools and commands, including when the request says to
   implement or fix something. They are advice to a model, not enforcement.
4. `session/prompt` with the user's text, and answers to the agent's permission requests as in
   [Permissions on the ACP channel](#permissions-on-the-acp-channel).

### What the agent must do

| The agent | Otherwise | Seen in **Output → Warden** |
| --- | --- | --- |
| Answers `initialize` with protocol version 1 over stdio | The connection fails and its reason is announced | `acp.negotiated` at the Debug log level |
| Starts the stdio MCP server named in `session/new` and `session/load` | It can read and chat but cannot propose; Warden warns once in that conversation | `edits.mcp.connected`, `edits.mcp.initialized` with the agent's MCP client name, `edits.mcp.tools_listed`; `edits.mcp.unconnected` when a turn starts without the relay |
| Asks before writing or running a command, or has no such tool | Warden declines what is asked; it cannot stop an agent that does not ask | `acp.permission.declined_mutation` |
| Keeps a tool call open for as long as a review takes | `submit` returns only when the user decides; if the agent gives up first the submission is withdrawn and the edit list is kept | `edits.submit.withdrawn` |
| Loads the sessions it advertised as loadable once they received a prompt | Opening that chat fails, the record is kept and the user chooses **New Session** | A `session/load failed` report with the agent's error |
| Gives its model selector the category `model` | The choice is not remembered for new sessions | |
| Gives its mode, model and reasoning selectors the categories `mode`, `model` and `thought_level` | Task Chat shows the first selector of each of those categories and no other; only an agent that uses none of the three has its first three selectors shown instead | |

A relay that cannot reach Warden exits with the reason on its stderr, prefixed `warden edit tools:`.

### What a profile cannot change

A profile changes how the process is started, not what it says. The last three rows of the table
are what the agent says: they change only in the agent, or in a stdio proxy placed in front of it,
which is again just a `command`. Warden has no per-agent switch for them.

### Checking a profile

Save `warden.acpAgents` in User or Remote User settings; Warden reconnects by itself and announces a
failure once with its reason. Then create a task, open its chat and look for the three
`edits.mcp.*` events above. Ask for a one-line edit: the task must show **Review**, and the
folder must be unchanged until **Accept Edits**.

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

The profile setting is described in [VS Code](vscode.md#acp-agent-configuration);
the protocol details are in the [ACP design](acp-design.md).

## Trying the Messages API agent in a terminal

```sh
node --import tsx scripts/edit-agent.ts <folder> [model]
```

The script runs the same loop and tools as the `anthropic` channel and asks for the decision on
each submission in the terminal.
