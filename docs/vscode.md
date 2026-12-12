# VS Code

The Marketplace display name is **Warden Workspace Review**; the extension ID remains `xbghc.warden`.
The extension is the product entry point. It invokes the typed `@warden/engine` API directly, without
HTTP, a listening port, a browser server or an installed Warden CLI.

## Install from source

```sh
pnpm install
pnpm package:vscode
code --install-extension packages/vscode/warden-0.27.31.vsix
```

Warden automatically uses the Git repository of the single open folder; there is no separate project selector.
Open the primary directory and configure an agent through **Warden: Configure ACP**. Warden connects
automatically at startup and after profile changes. Once connected, choose **Warden: Select Base Branch**. The branch must be checked out in
primary. Then choose **Open Work Folder**: Warden creates `<primary>-work`, a linked worktree of primary, and opens it.
Work in that window from then on; a window on primary offers only **Open Work Folder**. In a multi-root window, **Warden: Select Repository** selects one repository; the selection is remembered.
Git and user-script dependencies must exist where the workspace lives. VS Code 1.106 or newer and Workspace Trust are required;
browser-only virtual filesystems are unsupported. SSH, WSL and containers use the workspace extension host.

## Workbench

The Warden sidebar stacks two native collapsible views: **Workbench** and **Settings**. Both appear
by default; Settings uses a native tree for ACP controls and scripts. Workbench contains ordered tasks as
top-level items, without grouping rows. A task describes planned work; its
**Workspace** is its allocated execution context, with an assigned directory and branch. **Sync Work Folder** composes the base branch commit and connected task changes into the
work folder and keeps your edits there; **Rebase** brings a task workspace forward through an explicit rebase.

Task context menus and the Command Palette offer **Delete Task…**. Confirmation discards the task's
pending work and releases its workspace without a backup, normally retaining the directory and
ignored local environment files. A local agent connection is closed as part of that confirmed action.
Already contributed base-branch commits remain. Interrupted cleanup stays visible with **Retry Delete**.

Warden's sidebar and activity-bar entry appear only when the window contains at least one workspace
folder. An empty window or a saved workspace with no folders does not show a repository picker.
Warden automatically connects to the configured ACP server. **Configure ACP** stays hidden during
workspace loading and pending connections. If setup, authentication or recovery is needed after loading,
Workbench contains only **Configure ACP**, revealing the Settings view below it. There is no separate
connection-check page. Connection progress, errors, authentication and reconnect controls live in Settings.
Repository discovery shows **Opening repository…**. Once connected, it offers **Select Repository** when needed and
**Select Base Branch**. An existing branch resumes its saved workbench. Other workflow panels link to
Settings while unavailable, and ordinary commands remain blocked until connected.

Tasks, connections, review, rebase and chats are available only in the window opened on the work
folder. In a window opened on primary, Workbench shows **Configure ACP** or **Select Base Branch**
while they are needed and then only **Open Work Folder**, which creates the folder if needed and opens it.

Selecting a base branch starts tracking it in Warden, including branches without tasks. Switching
the primary checkout in Git or VS Code automatically restores previously tracked branches.
Untracked branches and detached HEAD show no tasks, work folder status, synchronization checks or recovery
messages. Automatic work folder updates pause, and **Select Base Branch** remains available to start using
Warden there. Selection is remembered per
repository and base branch. Existing tasks and commit drafts remain
with their tasks. Branches at the same commit are still separate contexts; old page actions are rejected
after a switch. Existing native diffs and ACP conversations retain their original task.

Finish delivery preparation and disconnect work folder connections before switching between tracked branches.
If Git switches to another tracked branch while either is still active, the sidebar explains why Warden
remains on the previous branch and asks you to return there to resolve it. Untracked branches quietly
retain that work for your return. Unfinished Git operations never select another requirement.

The native workbench tree opens directly into tasks and their changed files. With no tasks, **New Task**
is available in the empty view and heading. The heading exposes refresh, add-task and rebase; its
**More Actions** (⋯) offers **Run in Work Folder** and **Pull Base Branch**,
and reveals **Settings** in the sidebar. Repository selection appears only when needed or in multi-root
windows; work folder recovery actions appear while their failures persist. The work folder has no editor page or tree row.
The status bar shows work folder synchronization; conflicts and setup failures remain visible above the task list.
Each allocated task offers Agent, work folder connection and commit as inline actions; its context menu holds opening the workspace,
renaming, delivery records, synchronization, copying and recovery. Allocation failures expose
retry on the same task; script failure rows expose script output and retry.

Task file lists collapse independently and preserve that choice across refreshes. Selecting a task
opens its Task Chat while keeping any existing native diff and scroll intact; background updates do not advance a pinned review.
Drag a task or press Alt+Up/Down with its row focused to change plan order. The Command Palette also
provides an explicit move picker. Drag data and menu actions are bound to the originating repository
session, so old operations cannot affect another requirement after navigation.

Add-task uses a native input box for the title. Enter creates the task and automatically assigns its
workspace and branch, then runs the configured initialization script. Escape cancels while retaining
the draft and prior task selection. Drafts belong to their repository and base branch and
clear after the task is saved. Directory and storage details require no user input. Older unallocated
plans are prepared automatically on use; archived plans require restoration. Creating a task does not launch an agent.

The commit action uses a native input box. Enter submits with ordinary Git hooks and signing;
Escape retains the draft without staging. Task, repository and review version stay pinned while
typing. Failures remain visible in the row tooltip and native notifications; context actions expose
recovery and re-review. Opening a workspace uses a new VS Code window.

Delivery records use native pickers leading to read-only commit diffs. Script output uses the Warden
output channel. **Rename Task** uses a native input box prefilled with the saved title; tasks have
no notes. Batch rebase retains a dedicated editor panel. Settings opens setup scripts in native text editors;
Save updates the script for its original repository, preserving unrelated script configuration and
distinct legacy reuse scripts. Unsaved edits stay in the editor; stale repository or script versions
cannot overwrite current configuration. Workspace scripts run on allocation; work folder setup retains its normal automatic triggers. Work folder diagnostics use the Warden output channel. Task Chat uses the Secondary Side Bar. Prefer native controls
for future interactions and choose a webview only when its particular layout warrants one.

Packaged webviews follow VS Code themes and send a finite validated action vocabulary to the host.
ACP conversations retain their original task independently of tree selection.

## ACP agent configuration

ACP is the currently implemented integration. The [agent contract](agent.md#minimum-integration-contract)
requires messaging and task-workspace binding, not ACP or ownership of the agent process. Other
integrations must implement and verify those capabilities before they can unlock the workbench.

Use **Configure ACP** to reveal the native **Settings** view below Workbench and expand its ACP section,
including when it was previously collapsed or hidden. The configuration rows below appear while no
agent is connected; once one is, use **Disconnect ACP** to change the configuration. **Choose Agent Preset** opens the
native Codex/OpenCode picker. Each preset has one stable profile ID; selecting an existing preset
opens its settings without adding a duplicate. Saving connects automatically, using the new preset.
At startup Warden uses the last successfully selected profile when available, otherwise the first
configured profile. No profile picker opens automatically.

The startup connection initializes ACP and an empty session without a work prompt or Warden task.
It stays open while Warden runs. Configuration replacement, disconnect, failure and shutdown close its
stream and stop its owned process. Task conversations keep separate connections in their own workspace
directories; shutdown closes those too. Saving profiles or reopening Warden never resumes task work.
If authentication is required, sign in explicitly in Settings or externally and use **Connect ACP**.
Failures retain their reason and reconnect controls; Warden does not restart a failing agent repeatedly.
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

Expand **Configure ACP → ACP → ACP Setup Guide** in Settings for the upstream installation guides.
The guide stays collapsed until requested. **Agent Profiles** opens native User or Remote User settings
for detailed configuration. Other workflow pages link to Settings; Task Chat contains no preset picker
or setup guide.

### Custom agent examples

Open **Configure ACP → ACP → Custom Agent Example** for the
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
authentication actions appear in Warden Settings; detailed diagnostics are in **Output → Warden**.

### Task Chat

Open a task's **Chat with Agent** to show **Task Chat** in the Secondary Side Bar. Opening automatically
resumes the saved session or creates the first session, without a manual connect or create step.
New conversations use the agent verified in workbench setup; existing conversations retain their agent.
Agent configuration and the ACP setup guide stay in workbench setup and settings.
**Switch Task Chat** in the view title chooses another task; selecting a task
in the workbench opens the same chat. **Open Chat in Editor** expands the same conversation;
**Move Chat to Side Bar** returns it. Only one surface edits a task's chat at a time, while different
tasks may be expanded side by side. Drafts and reading positions survive switching. The composer
stays at the bottom, and session details and history scroll within the available height.
Hiding or switching a chat leaves its agent running. Task rows show permission requests, activity
and failures without stealing focus. VS Code remembers user changes to the view's location.

Opening a chat never sends a prompt. The view shows replies, tool activity and permission choices supplied by
the agent. Select an advertised authentication method if needed; terminal-based login must be completed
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
configuration options are not displayed. Task diffs open from the task in the native sidebar, not
from the chat header. **More Chat Actions** contains **New Session** and **Info: Show** /
**Info: Hide**, which toggles task paths, agent identity, session title and usage. Messages carry no
You/Agent sender label; user messages are set apart by their background.
Enter sends, Shift+Enter inserts a line, and the send button becomes Stop Turn while responding.
Permission requests, live notices and connection errors remain directly visible.

**Warden: Add Selection to Task Chat** appends selected editor text to a chosen task's draft; it does not send
the message. The excerpt includes its file or immutable review snapshot, line range and an unsaved
content label when applicable. The original editor and native review remain unchanged.

The conversation retains its original task, workspace identity and repository. One extension window owns each
task's executable connection; other tasks can run independently. Conversation records persist outside
the source repository. Reopening a disconnected chat loads the original session when the agent supports
it. Otherwise **New Session** starts again while retaining previous history. Warden never
silently resends a prompt whose outcome is uncertain.

**Stop Turn** requests cancellation. **Settings › ACP › Agent Processes** lists the agent processes
Warden started in this window: the workbench connection and each live task conversation, with its
agent, status and PID. The tooltip shows the workspace, repository, start time and executable. Selecting
a task row opens its chat. **End Agent Process** closes that connection and its process; a responding or
permission-waiting process asks for confirmation first, and a row whose process was already replaced
does nothing. Other windows list their own processes. Ending a process also stops the commands it was
still running; if one cannot be stopped, the action fails, names it and keeps the conversation's
ownership. Commands that detached from the agent earlier, and all commands on Windows, are not found.
While it runs, the agent owns its child commands and execution policies; coordinate ongoing work before
Git mutations. A turn ending never connects to the work folder, commits, delivers or rebases.
Native review and its source/baseline pins remain unchanged.

The implementation is tested with an SDK-compatible child-agent fixture and packaged extension flows.
That does not establish support for an untested authenticated third-party agent. See
[Working with agents](agent.md) and the [ACP design](acp-design.md) for the supported boundary.

## Edit, review and run

Edit and save your own code in the work folder. Agents edit task workspaces through their own tools and make every change to their code. Both sides of native
`warden-review` diffs are read-only snapshots. **Warden: Copy Review Location**, also available from the editor
context menu and Ctrl+Alt+C / Cmd+Alt+C, copies the original relative path and selected line range.
Snapshots can be read after a window reload, but a restored tab does not authorize a delivery.

Task review pins the source HEAD, saved content tree when applicable, delivery boundary and primary
HEAD. Changed saved content, a newer source commit or a changed baseline requires reopening the
current diff. Background refresh cannot advance the version the user reviewed. Saved uncommitted
changes can be connected to the work folder and delivered directly without a task commit. Binary changes
identify the pinned version for external review.
There are no read markers, staging controls or review-completion declarations.

Task workspaces are independent clones beside primary. The work folder, `<primary>-work`, is a linked
worktree of primary with a detached HEAD on Warden's composition; compositions are built in an external
shared repository at `<primary>-warden/repo.git` and only complete ones reach the folder.
The folder retains ignored dependencies and caches. Whatever differs from the composition is your own
edit and is kept: each update merges it onto the new composition, and a conflict leaves the folder
unchanged and reports the paths. A conflicting initial connection fails without changing the
selected combination; later conflicts keep the last composition and report stale content.
The index is reset to the composition on every update, so staging there does not last.

The window's own terminals, tasks and debug sessions already run in the work folder, so Warden has no
terminal command. **Run in Work Folder** executes the optional
`warden.previewCommand` through VS Code Tasks there; without a configured command it opens that setting.
Use `${command:warden.previewPath}` where a path is needed.
Normal saved changes synchronize automatically. **Sync Work Folder** appears
in the **More Actions** menu for stale, conflicting or failed synchronization; **Rerun Work Folder Setup** appears
for a failed configured setup script. Recovery entries remain visible until the problem clears.
Conflicts still require inspecting the affected paths and adjusting the sources, connections or your edits.
The Command Palette retains all work folder commands, including **Sync Work Folder**,
**Copy Work Folder Path** and **Show Work Folder Output**, regardless of the compact menu's selection.
Clicking the work folder status bar opens **Show Work Folder Output**: current composition, directory, last
successful sync, conflict paths and recorded setup status, output and exit code. Reading output does
not synchronize or run setup. **Refresh** only rereads visible state; it does not invoke **Sync Work Folder**.
**Select Base Branch** remains in initial setup and the Command Palette. Later context changes follow
tracked branches checked out through Git in primary. Settings is the single configuration entry in More Actions;
the unavailable-agent welcome still offers **Configure ACP**.

Your own edits appear in the native Source Control view of the work folder window as its working-tree
changes. **Commit Work Folder to Base Branch**, in the Source Control title menu and the Command
Palette, asks for a message, prefilled from the Source Control input box, and commits those edits to
the base branch in primary with ordinary hooks and signing. Edits that only apply on top of a
connected task's changes are refused until that task is committed. No action sends an edit to a
task; ask its agent instead. A commit made with the native Source Control button stays on the
folder's detached HEAD and does not reach the base branch.

**Pull Base Branch** runs `git pull --ff-only` in primary as a VS Code task in the terminal, with
native credential prompts and output; the work folder then updates to the new base commit. Fetch and
push with Git in primary; Warden adds no commands for them.

The engine combines repository-change hints, state-file notifications and periodic checks. Work folder
updates still compare content hashes and debounce. A separate background-owner lease
prevents duplicate work folder writers in multiple windows; writes retain the existing repository lock.
Closing the final Warden window stops synchronization. On reopening, journals and actual content are
checked before synchronization resumes. Programs running in the work folder are not restarted or killed by Warden.

## Environment setup

Expand **Settings** below Workbench, use **More Actions (⋯) → Settings**, or run **Warden: Settings**.
Select **Workspace Setup Script** or **Work Folder Setup Script** to edit a multiline shell script in the
native text editor. Save updates the original repository's configuration; clearing and saving removes
the script. Initialization runs for every fresh allocation, including when an internally available
directory is used. A distinct legacy reuse script has its own row and is preserved when editing the
workspace setup script. **Work Folder Command** opens the native VS Code setting for the development server.

Work folder setup runs on initialization, successful code updates, configuration changes and explicit retry.
Its success, output and exit code are separate from code synchronization. It receives `WARDEN_REPO`,
`WARDEN_WORKTREE`, `WARDEN_PREVIEW`, `WARDEN_DEVELOPMENT_BRANCH` and `WARDEN_HOOK_EVENT=preview`.
Workspace initialization receives the task context documented in [Working with agents](agent.md).
Use **Rerun Work Folder Setup** on the configured **Work Folder Setup Script** row for an explicit rerun,
including after a successful run. The action remains bound to that row's repository and branch context.
Scripts use the existing POSIX shell selection, ten-minute timeout and bounded output. Windows uses
Git for Windows' shell. Task descriptions never become executable script configuration.

## Delivery and history

Review the intended version, then use the commit action on its task row. VS Code opens its
top input box for the commit message; Enter submits and Escape cancels while preserving the draft.
Cancellation does not stage files. The submitted message and reviewed versions are fixed for that operation. Uncommitted primary
files block delivery. Other connections remain in the work folder. Ordinary commit hooks and
signing run in primary; success records the exact commit and delivery association.

A hook failure retains the prepared contents. Fix the cause, reopen the retained staged diff, and retry.
A manually created commit must be reopened before recording it. Interrupted preparation has an explicit
recovery action. **Finish Recovered Commit Preparation** remains available only after the original primary content has
been restored and verified; it does not reset or clean user files. Commit success and subsequent work folder
failure are separate results.

**Rebase** displays checks with their revisions and times. Select one, several or all, then request
rebase. Every result is displayed, including skipped and failed items. Checks never mutate active files;
Git cleanliness does not establish agent idleness. With `warden.autoRebase` on (the default), idle
workspaces that check as **Can Rebase** are rebased automatically and a notification names them; a
skipped automatic rebase shows a warning. See [Automatic rebase](worktrees.md#automatic-rebase).

Use VS Code's native Source Control Graph to browse base-branch commit history. Warden's
history browser and arrangement interface are deferred. Existing history drafts and engine journals
are retained; refresh and branch switching do not read or modify those drafts. Per-task delivery
records still open their commits through the native picker and diff flow.

## Existing data

The extension keeps the existing state-file path, schema version 1, unknown historical metadata,
numbered task directories, external Git storage and operation journals. It does not move task state
into a window-local store. Only UI selection and drafts use VS Code workspace storage. Native review
snapshots use extension storage. A preview directory kept in Warden's data directory by an earlier version is not carried over; connections are recomposed into the work folder.

Stop old Warden CLI processes before adopting this version. Old versions cannot interpret all current
work folder and recovery semantics; a new compatibility marker cannot make old code enforce them. The
repository contains a legacy in-process HTTP adapter only under `test/compat`, for regression tests.
It is not packaged or runnable as a product server. Existing external initialization scripts keep their
context, but scripts that used retired Warden CLI commands must be updated to use their own tools.

## Automated publishing

Only an explicitly requested `vX.Y.Z` tag publishes `xbghc.warden`. The extension manifest is the version
source; the repository root is a private workspace without an npm binary or publishing entry.
`pnpm check:release` validates release metadata; `pnpm check:vscode` validates the packaged assets.

CI tests the TypeScript and Git CLI engine on Windows, Linux and macOS, packages one JavaScript VSIX,
and exercises that same artifact in minimum-supported and stable VS Code hosts on all three platforms.
The release workflow publishes the tested bytes through the existing `vscode-marketplace` Entra
federated identity. Manual runs only verify Marketplace authentication. No local publication is performed.
The existing publisher Contributor permission and GitHub environment identity configuration remain in use.
