# VS Code

Warden is a workspace extension. It runs beside the folder in desktop VS Code, Remote SSH, WSL and
Dev Containers, requires VS Code 1.106 or newer and Workspace Trust, and uses the first workspace
folder as the user's folder. [Workflow](workflow.md) defines the product; this page describes its
surfaces.

## Install from source

```sh
pnpm install
pnpm package:vscode
code --install-extension packages/vscode/warden-<version>.vsix
```

## Workbench

The Warden sidebar (`warden.task`) renders structured task cards styled with VS Code's theme
tokens. It shows no connection state and no settings once an agent is available. A single flip
icon in the sidebar title bar (**Switch to Plan View** / **Switch to Tasks View**, or **Warden:
Toggle Plan View** in the Command Palette) flips the sidebar between its **Tasks** face and its
**Plan** face; Warden never switches faces automatically when tasks or plan reviews finish.

An inline composer card sits at the top (`New task on <branch>…`) with two discrete heights
(single-line and multi-line, placing the vertical scrollbar flush against the right edge of the
box): **Enter** (**Ctrl+Enter** / **Cmd+Enter**) saves the task and starts its agent run
immediately, **Shift+Enter** adds a new line, and **Up** / **Down** switches between previously
submitted task inputs while preserving any unsaved draft. Beside the send button sits the fixed-width
**Multi-Run (`N×`)** toggle (**Warden: Toggle Multi-Run** in the Command Palette): it keeps its
`N×` label whether Multi-Run is off or on so toggling never shifts the layout, and when lit (`N×`),
creating a task from the composer or **Warden: New Task** launches all candidate slots configured in
`warden.multiRunAgents` in parallel inside a single task card. Clicking the toggle before
`warden.multiRunAgents` is configured opens that setting in User settings.
With a task card focused, **Alt+Up** and **Alt+Down** reorder tasks; order has no other meaning.
**Rename Task** and **Delete** are on each card and in the Command Palette. Deleting stops any
running agent, discards its edit list, and changes no file in the user's folder.

Until an agent is available the view shows only a **Configure ACP** card, which opens the
[agent menu](#agent-menu). While the first connection is in progress the view stays empty. On the
`anthropic` channel the workbench is available immediately.

Each open task on the checked-out branch renders as its own card under segmented status tabs
(**Active**, **Review**, **Applied** and **Branches**):

- **Ready for Review** (accented left border, shown in **Active** and **Review**) when a submission
  is waiting, showing the agent's summary, a collapsible changed-files folder tree (with compacted
  single-child folder paths and `Edited` / `New` file leaves), and full-width **Accept** and
  **Reject** actions;
- **Running** with a single card-level spinner (`Naming task…` until the agent calls `set_title`),
  channel and active file step, live proposed edit count chip and **Stop** button while the agent
  connects or proposes edits;
- **No Submission** or **Failed** (warning border) showing the agent's message or failure reason
  directly in the card with a **Delete** button;
- **Stopped** when stopped by the user.

Stopped, failed and unsubmitted tasks take no further work and must be deleted and recreated with a
clearer prompt. Accepted tasks move into the **Applied** tab, and tasks created on other Git
branches appear under the **Branches** tab. The view badge, the **Review** tab counter and a status
bar item count the submissions waiting for review. Warden watches the folder's shared data
directory (`DataDirectoryWatcher`), so tasks launched, revised, accepted or rejected from the
`warden` CLI or Neovim update live in the sidebar without reloading or refocusing the window;
**Warden: Refresh** in the Command Palette reads it again on request.

### Plan view

Flipping the sidebar to the **Plan** face gives the checked-out branch a dedicated planning surface
backed by an external Markdown document (`warden:plan.md`), keeping `git status` clean:

- **Plan composer** (`Plan on <branch>…`): shares the **Multi-Run (`N×`)** toggle and keeps its own
  **Up** / **Down** prompt history separate from the task composer. Submitting starts a planning
  task whose running or **Ready for Review** card renders directly on the Plan face.
- **Native Markdown diff review**: clicking `Plan (<branch>)` on a review card opens VS Code's
  native diff editor with `.md` syntax highlighting and full inline diff commenting (`+` in the
  gutter) so you can ask the agent to split, reorder or refine steps before clicking **Accept**.
- **Interactive checklist**: once accepted (or edited directly via **Warden: Open Plan in Editor**
  / the pencil button, which refreshes the Plan view on save), the sheet shows completion progress
  (`X/Y complete`), section bands and checklist steps. Clicking **Start** on an unchecked step
  starts a task for that step in the background without flipping views, updating the row's leading
  status indicator (`running` → `review` with a **Review** button that opens its diff → `done` when
  accepted). **Warden: Clear Plan…** (trash button) removes the current branch's saved plan after
  confirmation.

### Agent menu

**Warden: Configure ACP**, in the Command Palette and the view's `…` menu, opens a native picker with
the actions the current state can use: **Connect ACP**, **Reconnect ACP**, **Cancel Connection** or
**Authenticate Agent** with the agent and its connection state beside it, **Disconnect ACP**,
**Agent Profiles**, **Allowed Tools**, **Multi-Run Agents**, **Custom Agent Example**, **Agent
Processes** while any run, **Agent Channel**, **Model** on the `anthropic` channel, and **Show
Output**.

A connection that fails, needs authentication or has invalid configuration is announced once by a
notification carrying the reason, the action that answers it and **Show Output**. The same failure is
not announced again until a new attempt has started. Nothing else in the window shows connection state.

### Multi-Run candidate tabs

When a task is started with Multi-Run enabled, all configured candidates share one task card instead
of duplicating task rows:

- Single-run tasks render no candidate tab bar.
- Multi-Run cards show a candidate tab strip under the task title (`label`, or derived `agent` /
  `agent #1`, `agent #2`) with static status dots (ready green, selected running blue, unselected
  running hollow, warning or muted) and a one-line slot summary (`agent` and optional per-slot
  `prompt`), keeping only one spinner in the card header pill while work is in progress.
- Selecting a candidate tab switches the card's summary, changed file list, native diffs, inline
  diff comments, **Accept `<label>`**, **Reject** (discarding only that candidate while siblings
  remain) and individual **Stop** button (**Stop All** sits in the card header while any candidate
  is running).
- Accepting any candidate writes its edit list atomically to disk, immediately stops and disposes
  all sibling candidate sessions, cleans up their edit lists and moves the task to **Applied**.

Configure up to 8 candidate slots in `warden.multiRunAgents` in User or Remote User settings:

```json
{
  "warden.multiRunAgents": [
    { "agent": "local-agent", "label": "Minimal", "prompt": "Keep the diff minimal; add no new files." },
    { "agent": "local-agent", "label": "Thorough", "prompt": "Cover edge cases and extract clean helpers." },
    { "agent": "anthropic", "model": "claude-sonnet-4-6", "label": "Sonnet" }
  ]
}
```

Each entry names an `agent` (a profile key from `warden.acpAgents`, or `"anthropic"`), an optional
`label`, an optional `prompt` appended to the task instructions for that candidate only, and an
optional `model` when `agent` is `"anthropic"`. Repeating the same `agent` runs independent
implementations in parallel against the same working tree without worktrees.

### Branches

A task belongs to the branch that was checked out when it was created. **Active**, **Review** and
**Applied** list the tasks of the checked-out branch, together with tasks of no branch: those
created in a folder without a repository or on a detached HEAD. Tasks of every other branch sit in
the **Branches** tab, grouped by branch with the task count.

A task of another branch can be renamed, stopped and deleted. Its submission is not offered for a
decision, because accepting writes the files that are checked out; accepting or rejecting from
another branch reports `Check out <branch> to continue this task, or move the task to the current
branch`. A waiting submission is kept and returns to the review list when its branch is checked out
again. A checkout is noticed without any command.

**Move here** on a task of another branch (or **Warden: Move Task to Current Branch** in the
Command Palette) continues it where the user is. Use it after a branch was renamed, merged or
deleted. Matching edits stay as written against the current branch's files; if an edit no longer
matches on the newly adopted branch, Warden starts a stateless revision turn to repair it.

Warden reads the branch from the repository's `HEAD` file and runs no Git command.

### TODO comments

While an agent is available, each `TODO` or `FIXME` comment in a file of the user's folder carries an
**Implement with Warden** CodeLens. Clicking it focuses the Warden sidebar and pre-fills the task
composer with instructions to implement that comment and remove it, so you can edit or add context,
toggle **Multi-Run (`N×`)** if needed, and press **Enter** to start. The marker must follow a
comment opener (`//`, `#`, `/*`, `*`, `<!--`, `--`, `;`, `%`) and be upper case. Files over 500,000
characters get no CodeLens. **Warden: Implement TODO with Warden** does the same for the line under
the cursor.

## Review

A **Ready for Review** card shows the agent's summary, any unmatched-edit notices, and the files
its edit list would change. Selecting a file opens VS Code's native diff editor: the left side is
the file in the user's folder as it is now, the right side is a read-only snapshot of what accepting
would write. A new file is compared with an empty document. In a snapshot, **Ctrl+Alt+C**
(**Cmd+Alt+C**) copies the file location or the selected line range.

**Accept** and **Reject** sit on the review card (and **Warden: Accept Edits** / **Warden: Reject
Edits** in the Command Palette), and you can leave inline comments directly on any line or line
range inside the diff editor (`+` in the line-number gutter) whenever you want the agent to modify
its proposal. Background tasks finishing while you review another task never steal editor or card
focus.

- **Inline diff comments** send the commented file path, 1-based line range, side (`proposed file`
  or `current file`), quoted lines and comment text to a fresh stateless revision turn pre-loaded
  with that candidate's saved edit list. If a submission is currently waiting for review, **Send
  Comment** starts the revision turn immediately. If the candidate is already revising an earlier
  comment, new inline comments queue on disk (shown on the thread and the running card, where a
  queued comment can still be cancelled) and flush together automatically as soon as that turn
  calls `submit`. Open diff snapshots refresh in place when the revised submission arrives.
- **Reject** discards that result with zero model calls without applying edits or opening a feedback
  prompt. On a single-run task (or when no sibling Multi-Run candidate remains active or ready), it
  closes any open review diff tabs for that result and removes the task; on a Multi-Run task with
  remaining candidates, it discards only the selected candidate.
- **Accept** matches every saved edit again in the files as they are then and writes all of them
  with zero model calls, or none. After a successful write the task moves to the **Applied** tab and
  any running sibling candidates stop automatically. If an edit does not match, nothing is written,
  the card lists `Edit #N cannot be applied`, and Warden starts a stateless revision turn so the
  agent repairs those edits and submits again.
- **Automatic conflict re-proposal on saved files**: while a submission is waiting on the
  checked-out branch, saving a target file (or accepting another task that touches the same file)
  re-checks the submission automatically. If any edit conflicts with the new disk content, Warden
  immediately launches a stateless revision turn with the unmatched-edit notices without waiting for
  **Accept**; if the disk change touches unrelated lines of the same file, open review diff
  snapshots refresh in place without re-running the agent. Unsaved editor buffers and branch
  checkouts never trigger re-proposal.
- Accepting is refused while a file the submission changes has unsaved changes in an editor. Save or
  revert it first.

Persisted **Ready for Review** submissions survive window reloads and CLI exits. If an active
`Running` agent process crashes or the window reloads before the turn calls `submit`, that
interrupted turn does not resume and is reconciled as **Failed**; delete the task and create a new
one. See [Edit lists](edits.md) for the matching rules.

## Stopping

**Stop** on a running task card (or **Warden: Stop Task** in the Command Palette) cancels the active
turn and ends that task's agent process; the task becomes **Stopped** and cannot run again. **Configure ACP →
Agent Processes** lists the processes Warden started in this window: the workbench connection and
each live task run, with its agent, status, PID, start time and executable. Selecting a row closes
that connection and ends its process, after a confirmation when a turn is running. A row whose
process has since been replaced does nothing, and other windows list their own processes.

Neither action proves that every command the agent started itself has stopped. Stopping a run
changes no file; only an accepted submission does.

## Agent channel

**Agent Channel** in the [agent menu](#agent-menu) opens `warden.agent` in User or Remote User settings.

| Value | Meaning |
| --- | --- |
| `acp` (default) | Start the configured ACP agent in the user's folder. Warden offers it its six tools as an MCP server, approves configured tools automatically and declines write and command requests. |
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
      "env": {},
      "model": "agent-model-id",
      "mode": "agent-mode-id",
      "thoughtLevel": "agent-thought-level",
      "configOptions": {},
      "allowedTools": ["*"]
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| Object key (`local-agent`) | The agent's stable name. Spaces and Unicode are allowed. |
| `label` | Optional display name; defaults to the key. |
| `command` | An executable on PATH, or an absolute path, on the workspace host. Only the executable goes here. |
| `args` | Optional array of literal arguments, one per element; defaults to `[]`. |
| `env` | Optional environment variables as strings, laid over the host environment. |
| `model` | Optional value for the agent's ACP `model` session config option (`category: "model"`). |
| `mode` | Optional value for the agent's ACP `mode` config option (`category: "mode"`), or legacy `session/set_mode`. |
| `thoughtLevel` | Optional value for the agent's ACP reasoning config option (`category: "thought_level"`). |
| `configOptions` | Optional map of additional ACP session config options (`configId` to string or boolean). |
| `allowedTools` | Optional array of allowed tool names or kinds (`*` wildcards supported), overriding `warden.acpAllowedTools` for this profile. |

Warden starts the command directly. There is no shell, and `~`, `$VAR`, `${env:NAME}` and
`${workspaceFolder}` are not expanded. A path with spaces is one JSON string without extra quotes.
Warden sets the working directory to the user's folder, so the arguments should not name a project.

The command must exist on the workspace host and speak ACP over stdio, natively or through an
adapter; an ordinary CLI without ACP support does not work. There is no universal ACP flag: one
agent needs `["acp"]`, another `[]`. In a remote window the host is the remote machine, so its
paths, installation and login apply. Warden does not download, install or sign in to an agent.

The entry is compatible with a custom agent inside `agent_servers` in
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

**Custom Agent Example** in the agent menu opens a
[commented template](../packages/vscode/examples/acp-agents.jsonc) that ships with the extension.
Opening or editing it changes no setting; copy what you need into your own settings.

### Connecting

Saving the setting connects by itself. At startup Warden connects to the profile that last connected
successfully, or else to the first one, and never opens a picker on its own. If the profile sets
`mode`, `model`, `thoughtLevel` or `configOptions`, Warden validates and applies them on that
connection as well, failing visibly with the agent's available values when a value is not offered.
A failure is announced once with its reason and the action that retries it; Warden does not keep
restarting a failing agent. Details are in **Output → Warden**.

This workbench connection initializes ACP and opens an empty session. It sends no prompt and
belongs to no task, and it stays open while Warden runs. Changing the configuration, disconnecting,
a failure and shutdown close it and end its process. Each running task has a connection and process
of its own, started in the user's folder and closed when that task's run ends, and shutdown ends
any live task processes too. Saving a profile or reopening Warden never resumes a task's work.

When an agent reports that it needs authentication, use **Authenticate Agent**, or sign in outside
VS Code on the same host and use **Connect ACP**. A login that needs a terminal has to be done
outside VS Code.

## Settings

| Setting | Scope | Purpose |
| --- | --- | --- |
| `warden.agent` | User, Remote User | Channel for new tasks: `acp` or `anthropic` |
| `warden.anthropicModel` | User, Remote User | Model ID for tasks created on the `anthropic` channel |
| `warden.acpAgents` | User, Remote User | Named ACP agents: command, arguments, environment, session options and optional tool allowlist |
| `warden.acpAllowedTools` | User, Remote User | ACP tool names or kinds (`*` wildcards supported, `["*"]` by default) approved automatically without prompts |
| `warden.multiRunAgents` | User, Remote User | Candidate slots (`agent`, optional `label`, `prompt`, and `model` for `"anthropic"`) launched in parallel when Multi-Run is toggled on |
