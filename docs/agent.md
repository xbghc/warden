# Working with agents

In Warden the agent proposes and the user applies. Creating a task immediately starts the agent; it
reads the user's files, builds an [edit list](edits.md) and submits it; it does not write files,
run tests or run commands. The instructions Warden gives every agent say so, and each channel
enforces as much of it as it can.

## Channels

| | `acp` | `api` (`modelProviders`) |
| --- | --- | --- |
| Model reached through | An ACP agent process configured in `acpAgents` | A named provider in `modelProviders` (`anthropic`, `openai-chat` or `openai-responses` wire API), called directly by Warden |
| Model and session options | `model`, `mode`, `thoughtLevel` and `configOptions` in the `acpAgents` profile | `modelProvider`, `model` and per-provider `baseUrl`, `headers` and `model` |
| Tools the model has | The agent's own, plus Warden's MCP tools (`add_edit`, `add_file`, `remove_edit`, `submit`, `set_title`) | Eight supplied by Warden: read, list, search and the five task/edit tools |
| Can the model write or run commands | Only if the agent does so without asking; requests are declined | No such tool exists |
| Permission prompts | None: configured tools are approved once and all others declined | None |
| How long `submit` waits | Returns immediately after saving the submission to disk | Returns immediately after saving the submission to disk |
| Credentials | The agent's own | Per-provider `envKey` (environment variable name) or `apiKey` (redacted from logs) |

Choose the channel in `"agent"` (`"acp"` or `"api"`, or a provider ID from `"modelProviders"`) inside `~/.config/warden/config.jsonc`. Built-in `"anthropic"` (`wireApi: "anthropic"`, `envKey: "ANTHROPIC_API_KEY"`) and `"openai"` (`wireApi: "openai-responses"`, `baseUrl: "https://api.openai.com/v1"`, `envKey: "OPENAI_API_KEY"`) are available out of the box and can be overridden in `"modelProviders"` alongside custom gateways or local servers. A task keeps the channel, provider and model it was created with.

## Configuring an ACP agent

Warden has no code, preset or default for a particular agent. It branches on protocol fields and
negotiated capabilities, never on an agent's name or the text of its errors. This section is
everything Warden starts, sends and expects, so that a profile can be written from this page alone,
by the user or by an agent the user asks to read it. The setting's fields are in
[VS Code](vscode.md#acp-agent-configuration).

### What Warden starts

Warden starts the profile's `command` with its `args`, directly and without a shell, with `env`
laid over the host environment and the user's folder as working directory. One process carries the
workbench connection and each running task has its own process until that task's run ends.

The command is any executable, so it is also where an agent is fitted to Warden: a launcher that
passes the agent's flags, selects its read-only or ask-first mode, or runs it where the user's
folder cannot be written. Such a launcher must leave the folder readable, the agent's own state
writable and stdio untouched. Warden has tested no particular launcher and supplies none.

### What Warden sends

1. `initialize` with protocol version 1. The client capabilities offer no filesystem and no
   terminal method, and announce boolean config options, notices and context compaction. A task
   session also announces the `_meta.terminal_output_delta` convention.
2. `session/new` with the user's folder as `cwd`. A task session names one stdio entry in
   `mcpServers`, the relay to Warden's five tools; the workbench connection sends an empty
   list and no prompt.
3. Its instructions, as an appended system prompt when the agent advertises
   `agentCapabilities.sessionCapabilities.systemPrompt`, and otherwise as visible text on the task
   prompt, marked as provided by Warden. They name Warden's tools as the only way to change
   anything, tell the agent not to stop to ask questions, and forbid the agent's own write tools
   and commands, including when the request says to implement or fix something. They are advice to
   a model, not enforcement.
4. Configured session options (`mode`, `model`, `thoughtLevel`, `configOptions`) via
   `session/set_config_option` or legacy `session/set_mode`, in that order so model-dependent
   options refresh after `model` changes.
5. One `session/prompt` carrying the task description or `TODO` prompt, and immediate answers to
   permission requests as in [Permissions on the ACP channel](#permissions-on-the-acp-channel).

### What the agent must do

| The agent | Otherwise | Seen in **Output → Warden** |
| --- | --- | --- |
| Answers `initialize` with protocol version 1 over stdio | The connection fails and its reason is announced | `acp.negotiated` at the Debug log level |
| Starts the stdio MCP server named in `session/new` | It can read but cannot propose; Warden warns once for that task | `edits.mcp.connected`, `edits.mcp.initialized` with the agent's MCP client name, `edits.mcp.tools_listed`; `edits.mcp.unconnected` when a turn starts without the relay |
| Asks before writing or running a command, or has no such tool | Warden declines what is asked; it cannot stop an agent that does not ask | `acp.permission.declined_mutation` |
| Calls `submit` before ending its turn | `submit` persists the proposal and completes immediately; a turn that ends without calling `submit` closes its session as **No Submission** and must be deleted and recreated | `task.turn.no_submission` |
| Gives its mode, model and reasoning selectors the categories `mode`, `model` and `thought_level` when configured via `mode`, `model` or `thoughtLevel` | Use `configOptions` with the agent's exact option ID instead | |

A relay that cannot reach Warden exits with the reason on its stderr, prefixed `warden edit tools:`.

## Permissions on the ACP channel

There are no interactive permission prompts. Warden answers every `session/request_permission`
immediately in this order:

1. Warden's own five MCP tools (`add_edit`, `add_file`, `remove_edit`, `submit`, `set_title`),
   when carrying no diff or terminal content and not of kind `execute`, get the offered unique
   `allow_once` option.
2. A request of kind `edit`, `delete`, `move` or `execute`, or one carrying a diff or terminal
   content, gets the offered `reject_once` option, or is cancelled when none is offered.
3. Every other request is matched against the profile's `allowedTools`, or `warden.acpAllowedTools`
   when the profile omits `allowedTools` (`["*"]` by default). Entries match `*`, non-mutating ACP
   tool kinds (`read`, `search`, `think`, `fetch`, `switch_mode`, `other`), or `toolCall.name` with
   `*` wildcards. A matched request gets the offered unique `allow_once` option; unmatched requests
   and requests offering only persistent approvals (`allow_always`) are declined.

## Connection and processes

Warden connects to the configured ACP agent at startup and after configuration changes, with an empty
session and no prompt, validating any configured session options. The workbench appears once that
succeeds. Each proposal or revision turn starts its own connection and process in the user's folder
and closes it as soon as `submit` succeeds, the turn ends or the task is stopped. Persisted
**Ready for Review** submissions remain on disk with zero idle agent processes. **Configure Agent →
Agent Processes** lists and ends the processes currently running in this window.

The profile setting is described in [VS Code](vscode.md#acp-agent-configuration);
the protocol details are in the [ACP design](acp-design.md).

## Trying the Messages API agent in a terminal

```sh
node --import tsx scripts/edit-agent.ts <folder> [model]
```

The script runs the same loop and tools as the `anthropic` channel and asks for the decision on
each submission in the terminal.
