# VS Code

Warden is a workspace extension. It runs beside the folder in desktop VS Code, Remote SSH, WSL and
Dev Containers, requires VS Code 1.106 or newer and Workspace Trust, and uses the first workspace
folder as the user's folder. [Workflow](workflow.md) defines the product; this page describes its
native surfaces.

## Install from source

```sh
pnpm install
pnpm package:vscode
code --install-extension packages/vscode/warden-<version>.vsix
```

## Workbench

The Warden sidebar is one native tree view, the task list. It shows no connection state and no
settings.

It lists tasks in the order the user arranged. **New Task** asks for a title, saves the task
and opens its Task Chat. Selecting a task opens its chat. Drag a task, or press Alt+Up and Alt+Down
with the list focused, to reorder; order has no other meaning. **Rename Task** and
**Delete Task…** are in the task's context menu. Deleting stops the task's agent, discards its
conversation view and edit list, and changes no file in the user's folder.

Until an agent is available the view shows only **Configure ACP**. With no agent configured it opens
the preset picker; otherwise it opens the [agent menu](#agent-menu). While the first connection is in
progress the view stays empty. On the `anthropic` channel the view is
available immediately.

A task row shows what needs attention: **Review** when a submission is waiting, the agent's
activity while it responds or waits for a permission, **Applied** once its edits were accepted, and
**Failed** with the reason in its tooltip when its last command failed. The view badge and a status
bar item count the submissions waiting for review. The list refreshes itself; **Warden: Refresh** in
the Command Palette reads it again on request.

### Agent menu

**Warden: Configure ACP**, in the Command Palette and the view's `…` menu, opens a native picker with
the actions the current state can use: **Connect ACP**, **Reconnect ACP**, **Cancel Connection** or
**Authenticate Agent** with the agent and its connection state beside it, **Disconnect ACP**,
**Choose Agent Preset**, **Agent Profiles**, **Custom Agent Example**, **Agent Processes** while any
run, **Agent Channel**, **Model** on the `anthropic` channel, and **Show Output**.

A connection that fails, needs authentication or has invalid configuration is announced once by a
notification carrying the reason, the action that answers it and **Show Output**. The same failure is
not announced again until a new attempt has started. Nothing else in the window shows connection state.

### Branches

A task belongs to the branch that was checked out when it was created. The top level lists the tasks
of the checked-out branch, together with tasks of no branch: those created in a folder without a
repository or on a detached HEAD. Tasks of every other branch sit in one collapsed row per branch at
the bottom, showing the branch name and the number of tasks.

A task of another branch can be opened, renamed and deleted. Its chat takes no message and its
submission is not offered for a decision, because the agent reads, and accepting writes, the files
that are checked out; both report `Check out <branch> to continue this task`. A waiting submission is
kept and returns to the review list when its branch is checked out again. A checkout is noticed
without any command.

**Move Task to Current Branch**, in the context menu of a task of another branch, continues it where
the user is. Use it after a branch was renamed, merged or deleted. Its edit list is kept as written;
accepting matches every edit again in the current files.

Warden reads the branch from the repository's `HEAD` file and runs no Git command.

### TODO comments

While an agent is available, each `TODO` or `FIXME` comment in a file of the user's folder carries an
**Implement with Warden** CodeLens. It creates a task titled with the comment's words and opens its
Task Chat with a draft that points the agent at the file and line; nothing is sent until the user
sends it. The marker must follow a comment opener (`//`, `#`, `/*`, `*`, `<!--`, `--`, `;`, `%`) and
be upper case. Files over 500,000 characters get no CodeLens. **Warden: Implement TODO with Warden**
does the same for the line under the cursor.

## Review

A task with a waiting submission expands into the files its edit list would change. Selecting a file
opens VS Code's native diff editor: the left side is the file in the user's folder as it is now, the
right side is a read-only snapshot of what accepting would write. A new file is compared with an
empty document. In a snapshot, **Ctrl+Alt+C** (**Cmd+Alt+C**) copies the file location or the
selected line range.

**Accept Edits** and **Reject Edits…** are inline on the task row, in its context menu and in the
Command Palette. A decision covers the whole submission.

- **Reject Edits…** opens an input box. Its text is returned to the agent as the result of `submit`
  and the edit list is kept. Dismissing the box decides nothing.
- **Accept Edits** matches every edit again in the files as they are then and writes all of them, or
  none. After a successful write the task is **Applied**, its agent session is closed and it accepts
  no further messages. If an edit does not match, nothing is written, the row lists
  `Edit #N cannot be applied`, and the agent receives the same message so it can redo those edits.
- Accepting is refused while a file the submission changes has unsaved changes in an editor. Save or
  revert it first.

If the agent's process ends or the window reloads while a submission waits, the submission is
withdrawn and the edit list is kept; ask the agent to submit again. See [Edit lists](edits.md) for
the matching rules.

## Agent channel

**Agent Channel** in the [agent menu](#agent-menu) opens `warden.agent` in User or Remote User settings.

| Value | Meaning |
| --- | --- |
| `acp` (default) | Start the configured ACP agent in the user's folder. Warden offers it the four edit tools as an MCP server and declines its own write and command requests. |
| `anthropic` | Call the Anthropic Messages API with the user's own credentials from the extension host environment. The model has only the tools Warden supplies. `warden.anthropicModel` chooses the model, `claude-haiku-5-5` by default. |

A task keeps the channel, and on `anthropic` the model, it was created with. Changing the setting
affects new tasks only.

## ACP agent configuration

This section applies to the `acp` channel. On the `anthropic` channel there is no profile and no
agent process; see [Agent channel](#agent-channel).

**Choose Agent Preset** in the [agent menu](#agent-menu) opens the native Codex/OpenCode picker. Each preset has one stable profile ID; selecting an existing preset
opens its settings without adding a duplicate. Saving connects automatically, using the new preset.
At startup Warden uses the last successfully selected profile when available, otherwise the first
configured profile. No profile picker opens automatically.

The startup connection initializes ACP and an empty session without a work prompt or Warden task.
It stays open while Warden runs. Configuration replacement, disconnect, failure and shutdown close its
stream and stop its owned process. Task conversations keep separate connections, all started in
the user's folder; shutdown closes those too. Saving profiles or reopening Warden never resumes task work.
If authentication is required, use **Authenticate Agent**, or sign in externally and use **Connect ACP**.
A failure is announced with its reason and the action that retries it; Warden does not restart a failing agent repeatedly.
An empty session cannot guarantee provider behavior deferred until an actual prompt. Existing task
records and drafts survive connection failures and shutdown.

Choose a preset, confirm the executable name or absolute path on the workspace host, then press Enter
to save it. Escape cancels without writing. Existing profiles are preserved; choosing an already
configured preset opens settings rather than replacing it. **Custom Agent / Edit Settings** opens
`warden.acpAgents` for other agents, custom arguments and environment variables. Invalid configuration
goes directly to settings for repair.

| Preset | Executable | Arguments | Preparation |
| --- | --- | --- | --- |
| Codex | `codex-acp` | `[]` | Install the [Codex ACP adapter](https://github.com/agentclientprotocol/codex-acp), for example with `npm install -g @agentclientprotocol/codex-acp`, and follow its authentication instructions. The normal `codex` command is not an ACP server. |
| OpenCode | `opencode` | `["acp"]` | Install [OpenCode](https://docs.opencode.ai/docs/acp/) and configure its provider credentials on the workspace host. |

On Windows, choose the actual native `.exe` path. npm `.cmd` wrappers cannot be launched directly;
use **Custom Agent / Edit Settings** to configure `node` with the installed JavaScript entry point
and any required arguments instead. Saving a preset starts the automatic connection. Warden does not
download, install or authenticate the agent automatically, or set a model or permission policy.

**Agent Profiles** opens native User or Remote User settings for detailed configuration. Task Chat
contains no preset picker or setup guide.

### Custom agent examples

Open **Configure ACP → Custom Agent Example** for the
[commented template](../packages/vscode/examples/acp-agents.jsonc) bundled with the extension.
It opens in a native text editor, including offline. Opening or editing that example does not change
your settings. Use **Agent Profiles → Edit in settings.json**, or **Preferences: Open User Settings (JSON)**,
to copy the setting into your own configuration. In a remote window, use
**Preferences: Open Remote Settings (JSON)** on that workspace host. Keep existing settings and agents.

Configure `warden.acpAgents` in VS Code User settings, or Remote User settings for SSH, WSL and
containers. Executable profiles cannot come from workspace or folder settings. The executable must
exist on the workspace extension host and speak ACP over stdio, either natively or through an adapter.
It must execute its own file and command tools: Warden does not advertise ACP filesystem or terminal
capabilities or provide a shell runner, agent sandbox or execution guard.

```json
{
  "warden.acpAgents": {
    "local-agent": {
      "label": "My ACP agent",
      "command": "/absolute/path/to/acp-agent",
      "args": [],
      "env": {}
    }
  }
}
```

Copy the object **inside** `agent_servers` from [Zed](https://zed.dev/docs/ai/external-agents#custom-agents)
or [JetBrains](https://www.jetbrains.com/help/ai-assistant/acp.html#add-custom-agent) as the value of
`warden.acpAgents`; do not include the `agent_servers` wrapper or place it at the root of VS Code settings.
This supports their custom stdio entry shape, not their entire configuration file. Zed's optional
`"type": "custom"` is accepted. Client-specific options such as MCP forwarding, registry installation
and JetBrains execution environments are not implemented and must be removed. The agent must still
meet Warden's tool-capability requirements above.

| Field | Meaning |
| --- | --- |
| Object key (`local-agent`) | Stable name identifying the agent and its saved conversations. Spaces and Unicode are allowed; do not rename it to change only the display name. |
| `label` | Optional display name; defaults to the object key. |
| `command` | Installed executable name on PATH or absolute path on the workspace host. Supply only the executable here. |
| `args` | Optional array of separate, literal arguments; defaults to `[]`. Use the agent's documented ACP startup arguments. |
| `env` | Optional string environment overrides, merged with the host environment. For example, `{"EXAMPLE_OPTION": "value"}` only if your agent supports that variable. |

Replace the placeholder executable with an installed ACP agent or adapter. There is no universal ACP
startup flag: an agent might require `["acp"]`, another `[]` or a different argument list. Warden launches
the executable directly, with no implicit shell or expansion of `~`, `$VAR`, `${env:NAME}` or
`${workspaceFolder}`. Keep paths with spaces as one JSON string, without additional shell quotes.
Warden supplies the process and session cwd; do not hard-code another project in the launch arguments.
Use the agent's own login or inherited environment on the same host. A normal CLI without ACP support
cannot use this connection.

For a JavaScript adapter, use `node` (or its absolute path) as the command and the adapter entry point
as its first argument. On Windows, this avoids trying to launch an npm `.cmd` wrapper directly:

```json
{
  "warden.acpAgents": {
    "local-agent": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Agents\\adapter.js"],
      "env": {}
    }
  }
}
```

Replace those paths with the actual Node executable and installed adapter's documented entry point.
On Linux/macOS the equivalent is a native Node path and an absolute POSIX adapter path.
Remote windows launch on the remote host, so use that host's paths, installation and login.

Legacy arrays such as `[{"id": "local-agent", "label": "My ACP agent", "command": "/path/to/agent"}]`
still work. To convert one, make each `id` the object key, keep its `label`, `command`, `args` and `env`,
and remove the inner `id`. This preserves the profile identity used by existing conversations.
Preset saves preserve whichever format is already configured; new configurations use objects.
Saving User or Remote User settings triggers the normal automatic connection. Errors and
authentication actions arrive as a notification; detailed diagnostics are in **Output → Warden**.


### Task Chat

Open a task's **Chat with Agent** to show **Task Chat** in the Secondary Side Bar. Opening automatically
resumes the saved session or creates the first session, without a manual connect or create step.
New ACP conversations use the connected agent; existing conversations retain their agent.
A task created on the `anthropic` channel shows the same chat without profile, session selectors or
permission requests.
**Switch Task Chat** in the view title chooses another task; selecting a task
in the workbench opens the same chat. **Open Chat in Editor** expands the same conversation;
**Move Chat to Side Bar** returns it. Only one surface edits a task's chat at a time, while different
tasks may be expanded side by side. Drafts and reading positions survive switching. The composer
stays at the bottom, and session details and history scroll within the available height.
Hiding or switching a chat leaves its agent running. Task rows show a waiting review, permission
requests, activity and failures without stealing focus. VS Code remembers user changes to the view's location.

Opening a chat never sends a prompt. The view shows replies, tool activity and permission choices supplied by
the agent. Requests to edit, delete, move or run commands are declined by Warden and do not appear. Select an advertised authentication method if needed; terminal-based login must be completed
separately on the same host. There are no client-side file or terminal tool callbacks.

Connected conversations display the agent's session configuration selectors, such as model, mode or
reasoning level. Older agents can expose the legacy mode selector instead. Changes use only the
agent's offered values and wait for confirmation before another prompt can be sent. Available slash
commands appear when you type `/` at the start of the message. Type to filter, use Up/Down to choose,
Enter or Tab to insert, and Escape to dismiss; completion does not send the draft. Streamed thoughts, reported context usage
and cost, live notices and context-compaction updates are displayed when the agent provides them.
These reports do not change task state or run Git operations.
Mode, Model and reasoning effort appear in one row below the message text, followed by Send.
Only selectors provided by the agent appear; long values truncate rather than wrap. Other agent
configuration options are not displayed. Submitted edits are reviewed from the task in the native
sidebar, not from the chat. **More Chat Actions** contains **New Session** and **Info: Show** /
**Info: Hide**, which toggles the folder path, agent identity, session title and usage. Messages carry no
You/Agent sender label; user messages are set apart by their background.
Enter sends, Shift+Enter inserts a line, and the send button becomes Stop Turn while responding.
Permission requests, live notices and connection errors remain directly visible.

**Warden: Add Selection to Task Chat** appends selected editor text to a chosen task's draft; it does not send
the message. The excerpt includes its file or proposed-content snapshot, line range and an unsaved
content label when applicable.

The conversation retains its original task and folder. One extension window owns each
task's executable connection; other tasks can run independently. Conversation records persist outside
the user's folder. Reopening a disconnected chat loads the original session when the agent supports
it. Otherwise **New Session** starts again while retaining previous history. Warden never
silently resends a prompt whose outcome is uncertain.

**Stop Turn** requests cancellation. **Configure ACP → Agent Processes** lists the agent processes
Warden started in this window: the workbench connection and each live task conversation, with its
agent, status, PID, start time and executable. Selecting a row closes that connection and its
process; a responding or permission-waiting process asks for confirmation first, and a row whose
process was already replaced does nothing. Other windows list their own processes. These actions do not promise that every command
started by the agent has stopped. Ending a process withdraws a pending submission and keeps the edit
list. A turn ending changes no file; only an accepted submission does.

The implementation is tested with an SDK-compatible child-agent fixture and packaged extension flows.
That does not establish support for an untested authenticated third-party agent. See
[Working with agents](agent.md) and the [ACP design](acp-design.md) for the supported boundary.


## Settings

| Setting | Scope | Purpose |
| --- | --- | --- |
| `warden.agent` | User, Remote User | Channel for new tasks: `acp` or `anthropic` |
| `warden.anthropicModel` | User, Remote User | Model ID for tasks created on the `anthropic` channel |
| `warden.acpAgents` | User, Remote User | Named ACP agents: command, arguments and optional environment |
| `warden.acpAutoApproveReads` | User, Remote User | Approve an ACP agent's explicit reads of existing files in the user's folder once, without asking |

## Automated publishing

Only an explicitly requested `vX.Y.Z` tag publishes `xbghc.warden`. The extension manifest is the version
source; the repository root is a private workspace without an npm binary or publishing entry.
`pnpm check:release` validates release metadata; `pnpm check:vscode` validates the packaged assets.

CI runs the unit and agent-process tests on Windows, Linux and macOS, packages one JavaScript VSIX,
and exercises that same artifact in minimum-supported and stable VS Code hosts on all three platforms.
The release workflow publishes the tested bytes through the existing `vscode-marketplace` Entra
federated identity. Manual runs only verify Marketplace authentication. No local publication is performed.
The existing publisher Contributor permission and GitHub environment identity configuration remain in use.
