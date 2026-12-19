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

Until an agent is available the view shows only **Configure ACP**, which opens the
[agent menu](#agent-menu). While the first connection is in progress the view stays empty. On the
`anthropic` channel the task list is available immediately.

A task row shows what needs attention: **Review** when a submission is waiting, the agent's
activity while it responds or waits for a permission, **Applied** once its edits were accepted, and
**Failed** with the reason in its tooltip when its last command failed. The view badge and a status
bar item count the submissions waiting for review. The list refreshes itself; **Warden: Refresh** in
the Command Palette reads it again on request.

### Agent menu

**Warden: Configure ACP**, in the Command Palette and the view's `…` menu, opens a native picker with
the actions the current state can use: **Connect ACP**, **Reconnect ACP**, **Cancel Connection** or
**Authenticate Agent** with the agent and its connection state beside it, **Disconnect ACP**,
**Agent Profiles**, **Custom Agent Example**, **Agent Processes** while any run, **Agent Channel**,
**Model** on the `anthropic` channel, and **Show Output**.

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

Warden names no agent and ships no preset. A profile is written by the user, or by an agent the
user asks to follow [Configuring an ACP agent](agent.md#configuring-an-acp-agent), which also says
what Warden expects of the agent.

### The setting

Profiles live in `warden.acpAgents`, in User settings or, for SSH, WSL and containers, Remote User
settings. A workspace or folder setting cannot supply one. **Agent Profiles** in the
[agent menu](#agent-menu) opens the setting. With no profile that row is **Add Agent Profile**, and
with an invalid one **Fix Agent Configuration**. Choose **Edit in settings.json** there, or run
**Preferences: Open User Settings (JSON)** (**Preferences: Open Remote Settings (JSON)** on a remote
host), and paste the object.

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

| Field | Meaning |
| --- | --- |
| Object key (`local-agent`) | The agent's stable name. Saved conversations are bound to it, so do not rename it to change what is displayed. Spaces and Unicode are allowed. |
| `label` | Optional display name; defaults to the key. |
| `command` | An executable on PATH, or an absolute path, on the workspace host. Only the executable goes here. |
| `args` | Optional array of literal arguments, one per element; defaults to `[]`. |
| `env` | Optional environment variables as strings, laid over the host environment. |

Warden starts the command directly. There is no shell, and `~`, `$VAR`, `${env:NAME}` and
`${workspaceFolder}` are not expanded. A path with spaces is one JSON string without extra quotes.
Warden sets the working directory to the user's folder, so the arguments should not name a project.

The command must exist on the workspace host and speak ACP over stdio, natively or through an
adapter; an ordinary CLI without ACP support does not work. There is no universal ACP flag: one
agent needs `["acp"]`, another `[]`. In a remote window the host is the remote machine, so its
paths, installation and login apply. Warden does not download, install or sign in to an agent, and
sets no model or permission policy.

The entry has the shape of a custom agent inside `agent_servers` in
[Zed](https://zed.dev/docs/ai/external-agents#custom-agents) and
[JetBrains](https://www.jetbrains.com/help/ai-assistant/acp.html#add-custom-agent), so such an entry
can be copied as a value of `warden.acpAgents`, without the `agent_servers` wrapper. Zed's optional
`"type": "custom"` is accepted. Other fields of those clients, such as MCP forwarding, registry
installation and JetBrains execution environments, are rejected and must be removed.

On Windows, give a native `.exe`. An npm `.cmd` wrapper cannot be started directly; use `node` as
the command and the adapter's JavaScript entry point as its first argument:

```json
{
  "warden.acpAgents": {
    "local-agent": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Agents\\adapter.js"]
    }
  }
}
```

An array such as `[{"id": "local-agent", "label": "My ACP agent", "command": "/path/to/agent"}]`
is also read. To convert one, make each `id` the object key and remove the inner `id`; conversations
stay bound to the same name.

**Custom Agent Example** in the agent menu opens a
[commented template](../packages/vscode/examples/acp-agents.jsonc) that ships with the extension.
Opening or editing it changes no setting; copy what you need into your own settings.

### Connecting

Saving the setting connects by itself. At startup Warden connects to the profile that last connected
successfully, or else to the first one, and never opens a picker on its own. A failure is announced
once with its reason and the action that retries it; Warden does not keep restarting a failing agent.
Details are in **Output → Warden**.

This workbench connection initializes ACP and opens an empty session. It sends no prompt and
belongs to no task, and it stays open while Warden runs. Changing the configuration, disconnecting,
a failure and shutdown close it and end its process. Each task chat has a connection and process of
its own, started in the user's folder, and shutdown ends those too. Saving a profile or reopening
Warden never resumes a task's work.

A connection that succeeds does not prove that the first prompt will: an agent may check its login
or its network only then. When an agent reports that it needs authentication, use
**Authenticate Agent**, or sign in outside VS Code on the same host and use **Connect ACP**. A login
that needs a terminal has to be done outside VS Code.

## Task Chat

**Chat with Agent** on a task opens its conversation in **Task Chat**, in the Secondary Side Bar.
Selecting a task in the workbench opens the same chat, and **Switch Task Chat** in the view title
chooses another task. **Open Chat in Editor** moves the conversation into an editor tab and
**Move Chat to Side Bar** moves it back. A task's chat is shown in one place at a time, while chats
of different tasks can be open side by side in editors. Drafts and reading positions survive
switching, and hiding or switching a chat leaves its agent running. VS Code remembers where the
user moved the view.

Opening a chat connects by itself and never sends a prompt. It resumes the saved session, or starts
one when no prompt has reached the agent yet. A new ACP conversation uses the connected agent, and a
conversation keeps the agent it began with. A task created on the `anthropic` channel shows the same
chat without a profile, session selectors or permission requests.

### What the chat shows

The chat shows what the agent reports: replies, thoughts, tool activity and the permission choices
it offers, and, when it provides them, context usage and cost, notices and context compaction. None
of these change a task's state. Requests to edit, delete, move or run a command are declined by
Warden and do not appear. Messages carry no sender label; the user's are set apart by their
background.

A submission is reviewed from the task in the sidebar, not from the chat. Task rows show a waiting
review, a permission request, activity and failures without taking focus.

### Composer

Enter sends and Shift+Enter starts a new line. While the agent responds, the send button is
**Stop Turn**. Permission requests, notices and connection errors stay visible above the composer.

A row below the message holds the agent's mode, model and reasoning selectors, in that order. Only
selectors the agent provides appear, and [which of them](agent.md#what-the-agent-must-do) depends on
the categories the agent gives them; an older agent may offer its legacy mode list instead. A change
uses only values the agent offers, and another prompt can be sent once the agent has confirmed it.
Long values are cut short rather than wrapped.

Typing `/` at the start of the message lists the agent's slash commands. Type to filter, choose
with Up and Down, insert with Enter or Tab, dismiss with Escape. Inserting a command does not send
the message.

**Warden: Add Selection to Task Chat** appends the selected editor text to a task's draft without
sending it. The excerpt names its file, or the proposed-content snapshot it came from, and its line
range, and says so when the content is unsaved.

**More Chat Actions** holds **New Session** and **Info: Show** / **Info: Hide**, which toggles the
folder path, the agent, the session title and usage.

### Reconnecting and new sessions

Conversation records are kept outside the user's folder, bound to their task. One window holds a
task's connection at a time; other tasks run independently. Reopening a disconnected chat loads its
session when the agent can load sessions. When it cannot, **New Session** starts again and keeps
the earlier history. Warden never resends a prompt whose outcome is uncertain.

### Stopping

**Stop Turn** asks the agent to cancel. **Configure ACP → Agent Processes** lists the processes
Warden started in this window: the workbench connection and each live task conversation, with its
agent, status, PID, start time and executable. Selecting a row closes that connection and ends its
process, after a confirmation when it is responding or waiting for a permission. A row whose process
has since been replaced does nothing, and other windows list their own processes.

Ending a process withdraws a waiting submission and keeps the edit list. Neither action proves that
every command the agent started has stopped. A turn that ends changes no file; only an accepted
submission does.

Warden is tested with a fixture agent and the packaged extension, which does not establish that a
particular third-party agent works. See [Working with agents](agent.md) and the
[ACP design](acp-design.md).

## Settings

| Setting | Scope | Purpose |
| --- | --- | --- |
| `warden.agent` | User, Remote User | Channel for new tasks: `acp` or `anthropic` |
| `warden.anthropicModel` | User, Remote User | Model ID for tasks created on the `anthropic` channel |
| `warden.acpAgents` | User, Remote User | Named ACP agents: command, arguments and optional environment |
| `warden.acpAutoApproveReads` | User, Remote User | Approve an ACP agent's explicit reads of existing files in the user's folder once, without asking |
