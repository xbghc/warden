# ACP integration in the VS Code extension

This is the adopted scope for Warden's ACP integration, one of the two channels through which a task
reaches a model. The other channel calls the Anthropic Messages API directly and is described under
[Messages API channel](#messages-api-channel). What Warden needs from an ACP agent is listed in
[Working with agents](agent.md#what-an-acp-agent-must-support). VS Code remains the only product
entry point.
What the agent proposes, how the user reviews it and how accepted edits are written are described in
[Edit lists](edits.md).

## Responsibility boundary

Warden connects to a configured ACP agent or adapter over stdio using the official SDK's stable
protocol v1 client. Task connections additionally use the draft client system prompt field described
below when the agent advertises it; the workbench startup connection never does.

Warden owns the agent process that carries its stdio connection, session routing, text prompts,
streamed updates, tool-activity display and permission answers. It does not advertise or implement
ACP client filesystem or terminal capabilities. There are no `fs/read_text_file`,
`fs/write_text_file` or `terminal/*` client handlers, Warden shell runner or agent sandbox. An agent
that requires those client capabilities is outside this version's scope. Displaying a reported tool
call does not execute it in Warden.

The agent reads the user's folder with its own tools. It changes nothing there: it proposes an
edit list through four tools that Warden serves (`add_edit`, `add_file`, `remove_edit`, `submit`),
and files are written only when the user accepts a submission. Each task conversation starts one
local MCP server for those tools (`packages/vscode/src/edits/mcp.ts`) and names it as the single
stdio entry in `mcpServers` of `session/new` and `session/load`.

Warden answers the agent's own permission requests of kind `edit`, `delete`, `move` or `execute`,
and any request whose tool call carries diff or terminal content, with the offered one-time
rejection, or with the cancelled outcome when none is offered (`declineMutation` in
`packages/vscode/src/acp/read-permissions.ts`). Requests for Warden's own four tools are left for
the user. This stops an agent that asks before writing. It cannot stop an agent configured to write
or run commands without asking, so the agent's own read-only mode still has to be selected.

For task conversations, the user's folder (the first VS Code workspace folder) is the process and
session cwd. This supplies project context; it does not confine a local agent's filesystem or
process privileges. Agent permissions and execution policies remain the agent's responsibility.

## Task instructions

Every ACP task conversation receives the same Warden instructions
(`packages/vscode/src/edits/instructions.ts`). They explain that edits take effect only after the
user accepts them, that the agent always reads the original files, how to use the four tools and
what to do when `submit` returns feedback or reports an edit that cannot be applied. The text is
fixed. It contains no paths, task titles, credentials or current file state, and it neither
authorizes tools nor supplies a sandbox.

If `initialize` advertises an object at `agentCapabilities.sessionCapabilities.systemPrompt`,
the task client sends `systemPrompt: { mode: "append", content: [{ type: "text", text: ... }] }`
with both `session/new` and `session/load`. This uses the
[client system prompt draft](https://agentclientprotocol.com/rfds/client-system-prompt),
which is not part of the stable schema. It preserves the agent's default instructions, never requests
`override`, and renegotiates support for each connection. An agent may defer changes to instructions
on restoration until compaction. Rejection remains a visible connection error, without retrying the
request with the instructions removed.

An absent, null or malformed capability selects the ordinary-message fallback. Each user-triggered
`session/prompt` keeps the user's text in its first text block and appends a second block labelled
`[Warden instructions — provided by Warden as user-level context]`. Repeating this fixed text avoids
relying on retained history after restoration or compaction. The transcript includes the complete
sent text and its label; the composer draft remains the user's original input. **Show Full Message**
reveals a long sent message. This fallback does not claim system priority.
Neither task setup nor workbench initialization sends a work prompt, and the workbench's empty
availability session receives no instructions and no MCP server.

A binding is `{ repository, taskId, title, identity }` (`packages/shared/src/acp.ts`): the user's
folder, the task and a hash of the folder, task ID and creation time. Session creation, loading,
prompt submission, permission answers and record saves revalidate the binding against the saved task
list, so a deleted task cannot be marked ready or receive a pending prompt.

## Profiles and authentication

`warden.agent` selects the channel for new tasks: `acp` (the default) or `anthropic`. A task keeps
the channel it was created with. The rest of this section applies to `acp`.

`warden.acpAgents` is an object mapping stable agent names to `{ command, args?, env?, label?, type? }`,
matching the custom stdio entries inside Zed and JetBrains `agent_servers`. Names identify saved
conversations; `label` optionally overrides the display name, and Zed's `type: "custom"` is accepted.
Other client-specific fields are rejected rather than silently ignored. Arrays of
`{ id, label, command, args, env? }` are also accepted, with each `id` identifying saved
conversations. Preset saves preserve the format already in use.
Profiles are configured in VS Code User settings, or Remote User settings when the extension runs in
SSH, WSL or a container. Workspace and folder settings cannot supply executable profiles. The command
must be available on the workspace extension host. An executable and argument array are launched
directly, without a shell; task text and agent replies never become executable configuration.
The transport waits for successful process startup before sending its first ACP request. A missing
executable fails without writing to a pipe with no reader; conversation ownership is still released.

On the `acp` channel the workbench automatically connects at startup in a trusted workspace and after
User or Remote User profile changes. It uses the last successfully connected profile ID when still
configured, otherwise the first profile. Saving a new preset selects that profile for the automatic
connection. Settings changes are coalesced, the old connection is retired first, and startup never
opens a profile picker.

Initialization launches the profile on the workspace host with the user's folder as cwd, negotiates
ACP and creates an empty `session/new`. It starts once the saved task list has been read. It
advertises no client filesystem or terminal tools, cancels startup permission requests and never
sends `session/prompt`. No Warden task or conversation record is created. The agent may retain its
own empty session metadata. This connection stays alive after initialization; task controls become
available automatically, with no manual check page.

An unexpected connection or process exit makes the workbench unavailable. Authentication-required
responses retain the connection and expose supported login methods through **Authenticate Agent**;
authentication remains explicit. A failure is announced once by a notification that offers the retry,
and does not trigger an automatic restart or prompt retry. A provider may defer authentication or network validation until a prompt, so startup
cannot guarantee every later turn will succeed. A task connection of the same profile that fails to
start, create its session or keep its process also closes the gate.

Disconnect, configuration changes and extension shutdown cancel pending attempts and retire the owned
stdio process with bounded termination. The workbench connection escalates from SIGTERM to SIGKILL
after about one second; task connections after about two seconds, inside the time VS Code allows for
shutdown. Late results cannot mark a replaced connection ready. Task conversations keep their own
process and session, independently of this startup connection. Shutdown also closes those
connections, flushes local conversation and draft state and releases their claims. It does not
supervise agent-owned child commands. Existing tasks, edit lists, conversations and drafts remain
available for explicit recovery. Availability is held in the current window; startup remembers the
selected profile ID, not a persistent success flag.

Workbench connections emit local [startup performance diagnostics](development.md#startup-performance)
for cleanup, process creation, initialization and session creation. Failed, timed-out, cancelled and
authentication-required attempts retain their own outcomes; replacement attempts have distinct IDs.
Records contain no profile commands, credentials, protocol payloads or raw errors and are never uploaded.

Both workbench and task connections also use the local [diagnostic log](development.md#diagnostic-logs).
Connection IDs distinguish retries and replacements; task, conversation, turn and operation IDs
correlate session creation/loading, requests, permission waits, cancellation, persistence and cleanup.
Debug records include request methods and durations, process IDs/exits, protocol capabilities and tool
status; Trace records update types without their text or payloads. Failures retain bounded, redacted
provider error details and recent stderr, including failures during automatic startup. Stderr buffering
handles credentials split across chunks and drops oversized lines whole. Routine logs never serialize
prompts, thoughts, tool input/output or executable configuration. Arbitrary agent error text may still
include project context. Output failures cannot change connection behavior or prompt results.

Loading and pending connections, including the automatic connection scheduling delay, never show
**Configure ACP**. Once loading finishes, missing or invalid configuration, authentication, failed
connections and explicit disconnection expose the **Configure ACP** welcome button, with no task rows
or setup text. With no profile configured it opens the preset picker; otherwise it opens a native
picker of the actions the current state can use, with the connection state beside the first one.
Task Chat offers the same link; recovery, preset controls and agent processes live in that picker,
and the sidebar shows no connection state. Opening the picker does not change profiles or start an
additional connection.

**Custom Agent Example** opens the bundled commented JSON template in a native text editor.
It covers named profiles, arguments, environment overrides and Windows/JavaScript launchers.
Opening the example does not copy it into user settings or launch a process.

**Choose Agent Preset** opens a native picker with Codex, OpenCode and
**Custom Agent / Edit Settings**. Each preset has one stable profile ID.
Codex uses the `codex-acp` adapter; OpenCode uses `opencode` with `args: ["acp"]`. Choosing a preset
opens a native executable input; Enter appends it to User or Remote User settings, while Escape
leaves settings unchanged. The command can be a name on PATH or an absolute path on the workspace
host. Windows inputs use native executables; batch wrappers require an explicitly configured launcher.
Profiles are read again when saving, which preserves edits made while the input was open. Existing
preset IDs open settings instead of being replaced or duplicated. Invalid settings go directly to
repair and are never replaced with defaults. Task Chat does not duplicate the picker or ACP setup
guide.

These are configuration templates, not bundled agents or verified vendor integrations. They do not
install software, choose models, change agent permissions or supply credentials. Saving a preset
starts the normal automatic connection.
See the upstream [Codex adapter](https://github.com/agentclientprotocol/codex-acp) and
[OpenCode ACP guide](https://docs.opencode.ai/docs/acp/) for installation and authentication.

Profiles may describe a native ACP agent or an adapter. There is no vendor-specific SDK, bundled
agent, automatic installation or claim that an arbitrary coding CLI supports ACP. The agent's own
login and inherited environment remain available; optional profile environment overrides are
ordinary user configuration. Executable configuration and credentials are not sent to the webview
or stored in conversation history.

An advertised authentication method does not mean login is required. Task Chat shows login choices
only after an explicit ACP authentication-required response on its live connection, not while opening
a session or after an unrelated error. **I Have Signed In — Reconnect** replaces that task connection
so the agent can read credentials saved externally. It retains the conversation and draft, resumes
the saved session when available and never sends a prompt or starts a new login flow. Other failures
offer **Reconnect** without implying that the user's login is missing.

A user can select an authentication method advertised by the agent. Agents requiring an interactive
terminal login should be authenticated separately on the same host, using their documented login
command. Warden supplies no ACP terminal-auth facility. Authentication failure remains visible and
never triggers an automatic prompt retry.

## Task-bound conversations

Each conversation belongs to one task of one folder. Creating a task, selecting it or choosing
**Chat with Agent** opens the conversation in a shared Task Chat view, contributed to the Secondary
Side Bar (VS Code 1.106+). Explicit chat selection changes which conversation the view presents.
**Open Chat in Editor** and **Move Chat to Side Bar** transfer its one editable surface without
creating a session or process. Multiple tasks can have editor chats open.
Before switching or moving, the host requests and acknowledges the latest draft and reading position;
a failed capture leaves the current view available. Each mount receives a fresh routing token, and
queued messages from an old mount are ignored. Drafts and reading position belong to the task;
changing presentation never transfers them to another task.

Opening a chat shows saved history and automatically prepares its agent connection. If a saved
session exists, resume it with `session/load`; otherwise create the first session with `session/new`.
Opening a chat sends no prompt. New conversations use the profile of the live workbench connection,
independent of settings order or an older saved view selection. Existing records retain their
original profile, including after the workbench agent changes. A conversation whose first connection
failed before any session existed is still new and keeps no profile. The host rejects stale profile
choices for new conversations. Repeated opens share a pending connection attempt or reuse the active
session, without delaying navigation. Sending after a disconnect also restores the session before
submitting the new message. One executable connection is allowed per task; separate tasks can have
separate conversations. Each connection accepts one prompt at a time while other tasks and review
remain usable.

A submission waits in the native sidebar while the agent's `submit` call stays open. Rejecting it
returns the user's comment as the tool result in the same turn. Accepting it writes the edits, marks
the task `applied` and, once that turn has settled, closes the agent session. An applied task keeps
its transcript and starts no further session. See [Edit lists](edits.md).

The client includes text prompts, streamed agent text and thoughts, reported tool activity, user
permission requests, authentication, cancellation, disconnect, new sessions and supported session loading.
It does not automatically attach editor buffers or diagnostics.
Users can paste chosen context or use **Warden: Add Selection to Task Chat** to append selected
editor text to an open task's draft without sending it. The excerpt identifies its file or the read-only proposed
content it came from, its line range and any unsaved content. Rich context attachments and client
tool execution are outside this scope; the only MCP server Warden passes to the agent is its own.

Drafts belong to the task panel independently of the agent transcript. Host append/clear versions
and acknowledged local edit revisions preserve selections across delayed messages and edits across
new conversations. Reopened panels receive the current draft and subsequent completion acknowledgements.
Sending from a panel that has not yet received appended context requires reviewing the updated draft first.
A newer local edit can be sent across a delayed acknowledgement that only clears the previous draft;
it cannot bypass unseen appended context. Sending stays unavailable until the completed transcript
is persisted and its draft acknowledgement is settled, including when a panel is reopened mid-turn.
New chats start with an empty composer and Warden inserts no task text into it. While a submitted
draft is unchanged and its turn is running, the composer displays an empty input for a follow-up;
the host retains the original draft until completion. A failed turn restores that text only if the
user has not edited the draft. View
moves remap the submission revision so neither a sent draft nor newer typing is lost or resurrected.

Permission requests that Warden does not decline retain the agent's supplied description and choices.
With the User or Remote User `warden.acpAutoApproveReads` policy enabled (the default), Warden
automatically selects an offered `allow_once` for an explicit structured read of existing files inside
the user's folder. It uses the operation kind and every reported path, never the title or option
label. Directories, known sensitive paths, hardlinked files, symlinks that leave the folder and
ambiguous or unverifiable requests remain interactive. See
[permissions on the ACP channel](agent.md#permissions-on-the-acp-channel).
Warden returns only an offered option identifier or the protocol's cancelled outcome; it never
selects persistent approval automatically. Pending scope checks are bounded and cancel immediately
with the turn. A late check or click cannot answer a request from an old connection, turn, panel or window.
Long agent-provided permission labels, including commands and paths without spaces, wrap inside
the available sidebar width. A single request reserves space for its complete choice list while
command context scrolls separately. Short windows use a compact follow-up input without clearing
its draft and temporarily hide session selectors that cannot change during a permission wait;
sending and Stop Turn retain their existing behavior. Multiple or unusually large requests
remain reachable by vertical scrolling, without clipping the authorization scope horizontally.
Only an `allow_once` choice uses the default button style; persistent approvals remain secondary.
Agent-provided labels, ordering, IDs and authorization scope are unchanged.
When supplied, command, working-directory and justification fields appear as readable text before
the choices. Commands preserve line breaks and remain scrollable rather than being cut to two lines.
Raw request details remain available separately; presentation never changes the offered choices.
An additional JSON string layer around a command is decoded once for display, while shell escapes
and the original request remain available without interpretation or execution. A decoded command is
explicitly labelled as decoded JSON, including its hover text, and the disclosure retains the original
request. No shell unescaping or recursive decoding is applied.

The webview receives a finite, validated action vocabulary. Folder and session identity come from
the host-owned view binding, not arbitrary message fields. View-state messages contain only bounded
reading positions and profile IDs; they cannot change the binding or execute commands. Agent content
is stored as text and rendered with safe Markdown, including lists, tables and copyable code blocks.
Raw HTML is displayed as text; remote images are not loaded. HTTP(S) links open normally. Local
Markdown references use a finite `open-file` action, not a URI handler: the host validates the task
binding, resolves the real path inside the user's folder and rejects traversal, escaping symlinks,
binary files and files over 2 MB. An accepted reference opens the user's file at the supplied line.
Agent content cannot invoke a VS Code command or supply executable profile settings. Consecutive
completed tools and thoughts fold into compact groups; running tools, failures and agent replies stay
visible, and all recorded details remain accessible.

## Session controls and updates

The connection supports `session/set_config_option` and the older `session/set_mode`.
Session creation and loading read the agent's initial selectors. When `configOptions` is present,
including an empty array, it takes precedence over `modes`. Select options preserve agent ordering
and grouped labels; boolean options are enabled through the corresponding initialization capability.
Selectors can expose models, modes, reasoning levels or other agent-defined settings without
provider-specific configuration. Only identifiers and values currently offered by the agent are accepted.
Warden waits for the agent's confirmed state rather than changing selectors optimistically. A
configuration change and a prompt cannot run concurrently in the same task conversation.

After a successful model selection, Warden saves the agent-confirmed model in the task's conversation
record and as the default for that ACP profile in extension global state. New tasks and explicit new
sessions inherit this default; resumed conversations restore their own saved choice. Records
without a saved choice keep the agent's loaded model. Opening or restoring a conversation never
changes the profile default. Profile identity includes the executable, arguments and environment
variable names, so changing providers does not reuse an unrelated model preference; rotating credential
values does not discard it. Only bounded configuration and value IDs are saved, with no executable
configuration, credentials or cached model lists.

Restoration waits for fresh session controls and only applies a saved value still offered by the
same model selector. Model selectors use category `model`, with uncategorized ID `model` also accepted.
Missing selectors and removed values retain the agent's current model. A rejected restoration shows
a notice; a timeout retires the connection because the model is uncertain. Restoration sends no prompt,
and sending remains unavailable until it finishes. Failed, interrupted or stale selections do not
replace the saved preference. Other settings, including modes and permission choices, are not copied
between conversations.

Reasoning configuration follows the agent's actual
[session config options](https://agentclientprotocol.com/protocol/v1/session-config-options).
`thought_level` identifies a semantic category, not a required option ID or a universal set of levels.
Servers can advertise different IDs, named levels, budget values or no reasoning selector at all;
uncategorized options remain usable. Warden sends the exact advertised ID and value, never translates
them into fixed low/medium/high levels, and refreshes the complete option list after changing models.
Agent-specific configuration outside ACP is not inferred or edited by Warden.

Task Chat keeps mode, model and reasoning effort (`thought_level`) selectors in one composer footer
row, in that order, followed by Send/Stop Turn. Unavailable categories are omitted; an agent with
none of them shows its first three selectors instead. Other options are not shown. Footer selectors
and Send/Stop Turn share one control height; labels shrink independently of their square chevrons
and the fixed action.
Long values truncate without wrapping the footer and retain their full names on hover. Keyboard-accessible
picker menus open upward, stay within the viewport and show complete agent-provided names, groups and
descriptions. Selecting a value returns focus to the message input while confirmation is pending;
Escape closes a picker and restores its trigger focus without sending or changing the draft.
A pending configuration change or active turn closes an open picker; confirmed agent state remains the
source of displayed values. The **More Chat Actions** menu
contains task and session info and **New Session**; executable profiles, setup instructions and
process controls are absent.
Enter sends, Shift+Enter inserts a line, and Ctrl/Command+Enter remains supported. IME composition
never submits. Outside slash completion, Tab cycles the displayed mode selector (`mode` config option,
otherwise `modes`) in agent order through the same `set-config` or `set-mode` action as the picker.
The send control becomes Stop Turn during an active turn.

The layout draws on VS Code's [shared chat control sizing](https://github.com/microsoft/vscode/blob/9be315fcbf470a87d94d95a04e2f916d1fae5765/src/vs/workbench/contrib/chat/browser/widget/media/chat.css)
and [responsive picker layout](https://github.com/microsoft/vscode/blob/9be315fcbf470a87d94d95a04e2f916d1fae5765/src/vs/workbench/contrib/chat/browser/widget/input/chatInputPickerResponsiveLayout.ts).
Warden implements its footer with themed webview primitives and keeps provider-confirmed ACP state.

`config_option_update` replaces the entire configuration list. Mode, command, usage and session-title
updates are also accepted between turns. These controls are live connection state: disconnecting
clears them, and restoration obtains fresh state from the agent before applying a saved model choice.
An agent's session title does not rename the Warden task or change its binding.

`available_commands_update` supplies slash commands and optional input hints. There is no permanent
command button. Typing `/` as the first message token opens a filtered list above the composer,
without moving focus out of the input. Arrow keys change the selection; Enter or Tab completes it,
Escape dismisses it, and Shift+Enter still inserts a newline. Composition keystrokes do not complete
or send. Paths in prose and arguments do not open the list. Choosing a command replaces only the
command token and retains existing arguments and other unsent text. The user still sends the prompt
explicitly;
Warden never executes command text as a shell command.

Agent-provided thoughts are displayed separately from replies. Usage updates show the reported context
window and optional cumulative cost. These values describe agent reports, not local metering or
execution state. Live notices are displayed without adding them to saved history. Context compaction
updates keep one timeline entry per compaction ID, support replacement and streamed summaries, and
preserve summary/error patch state in saved history. Unknown extension metadata is ignored.

Tool activity also accepts the ACP v1 `terminal_output_delta` and `terminal_output` conventions:
append bounded output chunks only when their terminal ID matches the enclosing tool call, retain
the reported exit code or signal, and preserve the text through conversation saves and session replay.
Status-only and content updates do not erase output. Unknown or malformed metadata is ignored.
Reported exit codes and signals are stored as separate validated fields and shown beside the tool's
reported status in its collapsed row. A nonzero code does not change that status, and output text is
never parsed to invent an exit result. The generic terminal placeholder disappears when real output
arrives; an identical sentence supplied as ordinary agent output is preserved.
This is a passive transcript of what the agent reports; Warden provides no terminal execution or control.
After a turn ends or saved history is restored, unfinished activities show **Outcome Unknown**
without a running spinner. Their last reported status and output remain stored. A later turn or
session replay can supply a final status. Cancellation does not establish process termination.

The client advertises support for notices, context compaction, boolean configuration options and
`_meta.terminal_output_delta` display updates.
It continues to advertise no filesystem or terminal capabilities. Rich attachments,
global agent-session management and experimental v2 APIs are outside this integration.

## Ownership, cancellation and recovery

A cross-window owner claim prevents two extension hosts from opening executable connections for
the same task. It protects connection ownership only: it is not a lock on the user's files or on
agent tools. A claim is released only by its owner, or reclaimed after its owning process on the
same host has exited; a live owner cannot be displaced merely because its timestamp is old.
Another window can read saved history without taking that connection, and cannot save or archive
the record while the claim is held.

Confirmed task deletion closes this window's task connection first, so a late `submit` cannot reach
the user's files, then removes the task from the saved list. Connection claims and record saves
validate the task while holding the record's metadata lock, so a deleted task cannot receive new
connections or prompts or recreate its conversation record. While deletion is in progress, chat
draft and view capture still complete and executable actions are blocked. Deletion removes the
task's edit list, its conversation record and archived sessions and, for a conversation open in
this window, its draft and reading position. It
leaves the user's files unchanged. External agent histories remain external.

**Stop Turn** sends `session/cancel` and cancels pending permission requests. Warden continues to
handle the original prompt response. Selecting a process under **Configure ACP → Agent Processes**
closes the owned connection and its agent process; when a turn is running it asks for confirmation,
and a pending submission is withdrawn. The list holds only this window's live processes
(the workbench connection and task conversations), excluding retiring ones. Ending is bound to the
listed PID, so a stale row cannot end a replacement process. Neither a cancelled response, a completed
prompt nor an exited stdio process proves that all agent-started background commands have stopped.
Warden does not supervise those commands or kill unrelated terminals.
Stopping never changes the user's files, the conversation or the edit list.

Session metadata and conversation records are stored outside the user's folder, under `acp/` in the
folder's Warden data directory, and bound to the original task and profile. A reload or connection
loss preserves the last known record and marks uncertain work accordingly. Reopening the task chat
restores its connection; a connection failure alone does not trigger a restart loop. A prompt that
may have reached the agent is never resent automatically.
Record replacement remains atomic while bounded retries tolerate brief filesystem contention.
If replacement keeps failing, the previous record is retained and the save error remains visible.

On opening a disconnected or failed task chat, retire any failed connection and revalidate the binding
and profile. A turn the agent has not settled, including one whose cancellation timed out, is not a
failed connection: showing or selecting its chat leaves the process running. If the same agent supports
`session/load`, load its saved session and treat replayed updates as display history, not tool
execution or new prompts. Preserve the prior local record when loading fails. If loading is
unsupported, offer **New Session** while retaining the previous record; local transcript storage is not
a promise of restored model state. Changing agents likewise starts an explicit new conversation.
**New Session** archives the previous record and keeps the task's edit list.
An empty, uninterrupted conversation is an exception when Codex reports that its saved thread has
no rollout: Codex does not persist the thread before its first prompt. If loading replays no history,
create a replacement remote session automatically while retaining the local conversation and draft.
Keep the old session ID until replacement succeeds. Other load errors and conversations containing
history or uncertain work never trigger this fallback, and it never sends a prompt.
While the new record is saved and its temporary ownership claim is released, the panel shows
**Starting New Session** and disables connection and sending. It becomes disconnected
only after reset cleanup finishes, then connects automatically, so a newly visible record cannot race
that cleanup. **New Session** remains an explicit reset, not a prerequisite for first use.

Renaming a task updates the live conversation binding, persisted record and Task Chat title
without replacing the task identity or agent session.

## Messages API channel

With `warden.agent` set to `anthropic`, new tasks call the Anthropic Messages API directly
(`packages/vscode/src/edits/agent.ts`) with the model in `warden.anthropicModel` (default
`claude-haiku-5-5`) and the user's own credentials from the environment. Task Chat presents the
conversation through the same view (`packages/vscode/src/edits/api-session.ts`). There is no ACP
profile, agent process, permission request, authentication step or session selector, and the
workbench needs no connection before tasks can be created. The model has only the tools Warden
supplies, listed in [Edit lists](edits.md). Stop Turn aborts the request in flight. The transcript
is saved under `acp/` like an ACP record; the model's own context starts again after the window
reloads.

## Implementation and verification

| Layer | Responsibility |
| --- | --- |
| `packages/vscode/src/acp` | Profile validation, stdio/session lifecycle, task binding, connection ownership, permission answers and external records |
| `packages/vscode/src/edits` | Edit tools, their MCP server, the instructions, the Messages API agent and its Task Chat session |
| `packages/shared/src/acp.ts` | Conversation models and validated panel actions |
| `packages/webview/src/acp.tsx` | Task conversation, tool activity, permission choices and session controls |
| `packages/vscode/src/workbench.ts`, `sidebar.ts` | Task list, native review of a submission and the accept or reject decision |

Tests use `test/fixtures/acp-agent.mjs`, an SDK-compatible child agent that reports updates over ACP
and calls the MCP server it is given. They exercise capability negotiation without client tools, the
appended instructions and their fallback, task routing, permission and cancel behavior, declined
writes and commands, connection ownership, interruption and automatic restoration on opening. The
packaged extension-host suite covers the shipped bridge from task creation through review to an
accepted submission. See [ACP verification](development.md#acp-verification).

These tests establish the implemented protocol and packaging behavior. They do not establish
compatibility with a third-party authenticated agent or every adapter. A vendor-specific support
claim requires a recorded test of that agent/version and its authentication, cancellation and
session-loading behavior; no particular vendor is required to use the generic profile mechanism.

## Protocol references

- [ACP roles and methods](https://agentclientprotocol.com/protocol/v1/overview)
- [Initialization and capabilities](https://agentclientprotocol.com/protocol/v1/initialization)
- [Session creation and loading](https://agentclientprotocol.com/protocol/v1/session-setup)
- [Session configuration options](https://agentclientprotocol.com/protocol/v1/session-config-options)
- [Legacy session modes](https://agentclientprotocol.com/protocol/v1/session-modes)
- [Slash commands](https://agentclientprotocol.com/protocol/v1/slash-commands)
- [Tool calls and permission options](https://agentclientprotocol.com/protocol/v1/tool-calls)
- [Prompt cancellation](https://agentclientprotocol.com/protocol/v1/prompt-turn#cancellation)
- [Authentication](https://agentclientprotocol.com/protocol/v1/authentication)
- [Stdio transport](https://agentclientprotocol.com/protocol/v1/transports)
