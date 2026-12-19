# ACP design

ACP is one of the two channels through which a task reaches a model; the other calls the Anthropic
Messages API and is described under [Messages API channel](#messages-api-channel). This page records
how the ACP channel is built and why. What Warden expects of an agent is in
[Working with agents](agent.md#configuring-an-acp-agent), what the user sees is in
[VS Code](vscode.md), and the edit list is in [Edit lists](edits.md).

## What Warden owns

Warden connects to the configured agent over stdio with the official SDK's client for the stable
protocol, version 1. It owns the process it started, the routing of sessions to tasks, the text
prompts, the display of streamed updates and tool activity, and the answers to permission requests.

It offers the agent no filesystem and no terminal. There are no `fs/read_text_file`,
`fs/write_text_file` or `terminal/*` handlers, no shell runner and no sandbox, and an agent that
needs them does not fit. Showing a tool call the agent reports does not run anything in Warden.

The agent reads the user's folder with its own tools and changes nothing there. It proposes through
four tools that Warden serves (`add_edit`, `add_file`, `remove_edit`, `submit`), and files are
written only when the user accepts a submission. Each task conversation starts one local MCP server
for those tools (`packages/vscode/src/edits/mcp.ts`) and names it as the only stdio entry in
`mcpServers` of `session/new` and `session/load`.

A task conversation runs with the user's folder, the first VS Code workspace folder, as the working
directory of its process and session. That gives the agent its project; it does not confine what a
local process can read, write or run. An agent's own permissions remain the agent's business.

### Declining writes

Warden answers a permission request of kind `edit`, `delete`, `move` or `execute`, and any request
whose tool call carries a diff or terminal content, with the one-time rejection the agent offers, or
with the cancelled outcome when it offers none (`declineMutation` in
`packages/vscode/src/acp/read-permissions.ts`). Requests for Warden's own four tools are left to the
user.

This stops an agent that asks before writing. It cannot stop an agent configured to write or run
commands without asking, so the agent's read-only or ask-first mode still has to be selected.

### The binding

A binding is `{ folder, taskId, title, identity }` (`packages/shared/src/acp.ts`): the user's
folder, the task, its title and a hash of the folder, the task ID and its creation time. Creating
and loading a session, sending a prompt, answering a permission and saving a record all check the
binding against the saved task list first. A deleted task therefore cannot become ready or receive a
prompt that was waiting.

## Instructions

Every ACP task conversation receives the same instructions
(`packages/vscode/src/edits/instructions.ts`). They say that edits take effect only when the user
accepts them, that the agent always reads the original files, how to use the four tools, and what to
do when `submit` returns a comment or reports an edit that cannot be applied. The text is fixed. It
contains no path, task title, credential or file state, and it neither authorizes a tool nor supplies
a sandbox.

When `initialize` advertises an object at `agentCapabilities.sessionCapabilities.systemPrompt`,
Warden sends `systemPrompt: { mode: "append", content: [{ type: "text", text: ... }] }` with
`session/new` and `session/load`. This is the
[client system prompt draft](https://agentclientprotocol.com/rfds/client-system-prompt), which is
not part of the stable schema. Warden keeps the agent's own instructions, never asks for `override`,
and negotiates the capability again on every connection. An agent may apply changed instructions to
a restored session only at its next compaction. If the agent rejects the field, the connection
fails visibly; Warden does not retry without the instructions.

When the capability is absent, null or malformed, the instructions travel with each message. Every
`session/prompt` the user starts carries the user's text in its first text block and a second block
labelled `[Warden instructions — provided by Warden as user-level context]`. Repeating the fixed text
means it does not depend on history that restoration or compaction may have dropped. The transcript
shows the complete text that was sent, with its label, and **Show Full Message** reveals a long one;
the composer draft stays the user's own input. This fallback does not claim the priority of a system
prompt.

The workbench connection sends no instructions and no MCP server, and neither it nor opening a task
chat sends a prompt.

## Profiles and connections

`warden.agent` selects the channel for new tasks, `acp` by default, and a task keeps the channel it
was created with. The rest of this section applies to `acp`.

### Profiles

`warden.acpAgents` maps stable agent names to `{ command, args?, env?, label?, type? }`, the shape
of a custom stdio entry inside `agent_servers` in Zed and JetBrains. A name identifies saved
conversations, `label` overrides what is displayed, and Zed's `type: "custom"` is accepted. Other
fields of those clients are rejected rather than ignored, and so is any value that is not an object
of named agents.

Profiles come only from User settings, or Remote User settings when the extension runs in SSH, WSL
or a container. The command and its arguments are started directly, without a shell, on the
workspace host. Task text and agent replies never become executable configuration, and neither the
configuration nor credentials are sent to the webview or stored in a conversation.

Warden ships no preset and names no agent, and it never writes the setting. An invalid setting is
repaired by the user and is never replaced with defaults. There is no vendor SDK, bundled agent or
installer, and no claim that a given coding CLI speaks ACP.

### The workbench connection

On the `acp` channel the workbench connects by itself at startup in a trusted workspace, once the
saved task list has been read, and again after a change to the profiles. It uses the profile that
last connected successfully if it is still configured, and otherwise the first one. Several settings
changes in a row count as one, the old connection is retired first, and startup never opens a
picker.

The connection starts the profile with the user's folder as working directory, negotiates ACP and
creates an empty session with `session/new`. It offers no client filesystem or terminal, cancels any
permission request and never sends `session/prompt`. It creates no task and no conversation record,
though the agent may keep its own record of the empty session. The connection then stays open, and
the task controls become available without any manual check.

Availability belongs to the current window. Startup remembers which profile was selected, not that
it once succeeded. An agent may check its login or network only at the first prompt, so a successful
connection does not guarantee a later turn.

The workbench becomes unavailable when the connection or its process ends unexpectedly. It also does
when a task connection of the same profile fails to start, to create its session or to keep its
process. A failure is announced once by a notification that offers the retry; Warden neither
restarts the agent nor repeats a prompt.

### Closing

Disconnecting, a configuration change and shutdown cancel a pending attempt and end the process
Warden started. The workbench connection escalates from SIGTERM to SIGKILL after about one second
and a task connection after about two, within the time VS Code allows for shutdown. A result that
arrives late cannot mark a replaced connection ready.

Task conversations have their own processes and sessions, independent of the workbench connection.
Shutdown closes them too, saves conversations and drafts and releases their claims. Warden does not
supervise commands an agent started itself. Tasks, edit lists, conversations and drafts stay
available afterwards.

A missing executable fails before the first ACP request, because the transport waits for the process
to start instead of writing to a pipe nobody reads. The claim on the conversation is released all
the same.

### Authentication

An authentication method the agent advertises does not mean that a login is needed. Warden shows the
choices only after the agent answers with an authentication-required error on a live connection, not
while a session is opening or after an unrelated error.

A response that requires authentication keeps the connection, and **Authenticate Agent** offers the
agent's methods. **I Have Signed In — Reconnect** replaces the task connection so the agent can read
credentials saved outside VS Code. It keeps the conversation and its draft, resumes the saved
session when there is one, and neither sends a prompt nor starts a login. Other failures offer
**Reconnect** without suggesting that a login is missing.

A login that needs an interactive terminal is done outside VS Code on the same host, with the
agent's own command; Warden has no terminal to offer. A failed authentication stays visible and
never causes a prompt to be sent again.

### The Configure ACP button

While loading or connecting, including the short delay before the automatic connection, the view
shows no **Configure ACP**. Once loading has finished, a missing or invalid configuration, a needed
authentication, a failed connection and an explicit disconnection each show the button, with no task
rows and no setup text.

The button opens a native picker of the actions the current state can use, with the connection
state beside the first. With no profile the first row is **Add Agent Profile**, and with an invalid
one **Fix Agent Configuration**; both open the setting. **Custom Agent Example** opens the bundled
commented template in a text editor, which changes no setting and starts no process. Task Chat
names the **Warden: Configure ACP** command and holds no setup control or guide of its own. Opening the picker changes no profile and
starts no connection.

### Diagnostics

Workbench connections write local [startup performance records](development.md#startup-performance)
for cleanup, process creation, initialization and session creation. Each attempt has its own ID and
keeps its own outcome, whether it failed, timed out, was cancelled or needed authentication. The
records hold no command, credential, protocol payload or raw error, and are never uploaded.

Both kinds of connection also write to the [diagnostic log](development.md#diagnostic-logs).
Connection IDs tell retries and replacements apart; task, conversation, turn and operation IDs tie
together session creation and loading, requests, permission waits, cancellation, saving and cleanup.
Debug records add request methods and durations, process IDs and exits, negotiated capabilities and
tool status. Trace records add the type of each update, without its text.

A failure keeps bounded, redacted error details and recent stderr, also when it happens during the
automatic connection. Stderr buffering copes with a credential split across chunks and drops an
oversized line whole. Routine records never contain prompts, thoughts, tool input or output, or
executable configuration, though free-form error text from an agent may still mention the project.
A logging failure cannot change what a connection or a prompt does.

## Task conversations

### One conversation per task

A conversation belongs to one task of one folder. Creating a task, selecting it or choosing
**Chat with Agent** opens it in the shared Task Chat view, which is contributed to the Secondary
Side Bar (VS Code 1.106 or newer). **Open Chat in Editor** and **Move Chat to Side Bar** move the
one editable surface of a conversation without creating a session or a process, and several tasks
can have editor chats open.

Before a switch or a move, the host asks the view for its latest draft and reading position and
waits for the answer; if that fails, the current view stays. Each mount gets a fresh routing token,
and messages queued for an old mount are ignored. A draft and a reading position belong to their
task and are never carried to another.

### Opening

Opening a chat shows the saved history and prepares the connection by itself, without sending a
prompt. A saved session that a prompt reached is resumed with `session/load`; otherwise a session is
created with `session/new`, as [Recovery](#recovery) describes.

A new conversation uses the profile of the live workbench connection, whatever the order of the
settings or an older selection in the view, and the host rejects a stale profile choice for it. An
existing record keeps its profile, also after the workbench agent changes. A conversation whose
first connection failed before any session existed is still new and has no profile.

Opening the same chat again joins the pending attempt or reuses the session, without delaying
navigation. Sending after a disconnection restores the session first and then sends the message.
A task has one connection, different tasks have their own, and a connection takes one prompt at a
time while other tasks and review stay usable.

### Submissions

A submission waits in the native sidebar while the agent's `submit` call stays open. Rejecting it
returns the user's comment as the tool result, in the same turn. Accepting it writes the edits,
marks the task `applied` and, once that turn has settled, closes the agent session. An applied task
keeps its transcript and starts no further session. See [Edit lists](edits.md).

### What a conversation carries

A conversation carries text prompts, streamed replies and thoughts, the tool activity the agent
reports, permission requests, authentication, cancellation, disconnection, new sessions and, where
the agent supports it, session loading.

Warden attaches no editor buffer and no diagnostics by itself. The user can paste context, or use
**Warden: Add Selection to Task Chat** to append selected editor text to a task's draft without
sending it. The excerpt names its file, or the read-only proposed content it came from, its line
range and whether the content is unsaved. Rich attachments and tools run by the client are out of
scope, and the only MCP server Warden gives the agent is its own.

### Drafts

A draft belongs to the task's panel, independently of the transcript. The host numbers its appends
and clears, and the panel numbers its local edits; acknowledging both keeps a selection that
arrives during a delayed message and an edit made across a new conversation. A reopened panel
receives the current draft and the acknowledgements that follow.

A panel that has not yet received appended context must show the updated draft before it can send.
A newer local edit may be sent across a delayed acknowledgement that only clears the previous draft,
but it cannot skip appended context the user has not seen. Sending stays unavailable until the
finished transcript is saved and its acknowledgement has settled, also when a panel is reopened in
the middle of a turn.

A new chat starts with an empty composer; Warden puts no task text into it. While a sent draft is
unchanged and its turn is running, the composer shows an empty input for a follow-up and the host
keeps the original until the turn completes. A failed turn restores that text only if the user has
not typed since. Moving the view renumbers the pending submission, so neither a sent draft nor newer
typing is lost or brought back.

### Permission requests

A request that Warden does not decline keeps the description and the choices the agent supplied.
Warden returns only an option the agent offered or the protocol's cancelled outcome, and never
picks a persistent approval by itself.

Declining goes by the kind the agent reports and by diff or terminal content in the tool call. A
request to run a command that arrives with another kind, or with none, and without such content is
therefore not declined. It reaches the user, and Task Chat shows the command it carries so that the
user can reject it there.

With `warden.acpAutoApproveReads` on, which is the default, Warden picks an offered `allow_once` for
an explicit, structured read of existing files inside the user's folder. It judges by the kind of
operation and every reported path, never by a title or an option label. Directories, known sensitive
paths, hard-linked files, symlinks that leave the folder and anything ambiguous stay with the user;
see [Permissions on the ACP channel](agent.md#permissions-on-the-acp-channel). The checks are bounded
and end with the turn. A late check or click cannot answer a request from an old connection, turn,
panel or window.

Task Chat shows a request so that its scope can be read in full:

- Command, working directory and justification, when supplied, appear as text above the choices. A
  command keeps its line breaks and scrolls instead of being cut short.
- A command wrapped in one extra layer of JSON string is decoded once for display and labelled as
  decoded, also in its hover text. Nothing is unescaped for a shell or decoded further, and the
  original request stays available.
- Long labels, including commands and paths without spaces, wrap within the sidebar. One request
  reserves room for all its choices while the command scrolls separately; several or very large
  requests are reached by scrolling vertically, never clipped horizontally.
- Only an `allow_once` choice has the default button style. Labels, order, IDs and scope are the
  agent's and are not changed.
- In a short window the follow-up input becomes compact without losing its draft, and selectors that
  cannot change during a permission wait are hidden. Send and Stop Turn behave as usual.

### What the webview may do

The webview sends a fixed, validated set of actions. Folder and session identity come from the
binding the host holds, not from message fields. A view-state message carries only a bounded reading
position and a profile ID; it cannot change the binding or run a command.

Agent content is stored as text and rendered as safe Markdown, with lists, tables and code blocks
that can be copied. Raw HTML is shown as text and remote images are not loaded. HTTP and HTTPS links
open normally. A local reference is an `open-file` action, not a URI handler: the host checks the
binding, resolves the real path inside the user's folder and refuses traversal, symlinks that leave
the folder, binary files and files over 2 MB. An accepted reference opens the user's file at the
given line. Agent content can neither run a VS Code command nor supply a profile.

Consecutive finished tools and thoughts fold into compact groups. Running tools, failures and
replies stay visible, and every recorded detail can still be opened.

## Session controls and updates

### Selectors

Warden supports `session/set_config_option` and the older `session/set_mode`. It reads the agent's
selectors when a session is created or loaded. When `configOptions` is present, even as an empty
array, it takes precedence over `modes`. Select options keep the agent's order and group labels, and
boolean options are enabled through the matching capability at initialization.

Only identifiers and values the agent currently offers are accepted. Warden waits for the agent to
confirm a change and never shows it in advance, and a configuration change and a prompt cannot run
at once in one conversation. `config_option_update` replaces the whole list. Mode, command, usage and
session-title updates are accepted between turns as well.

Selectors are state of the live connection: disconnecting clears them, and restoring a session
obtains them again before a saved model is applied. A session title the agent sets does not rename
the task or change its binding.

### The model choice

After the agent confirms a model, Warden saves it in the task's conversation record and as the
default for that profile, in the extension's global state. A new task and an explicit new session
take the default; a resumed conversation restores its own choice. A record without a saved choice
keeps the model the agent loaded. Opening or restoring a conversation never changes the default.

A profile's identity covers its executable, its arguments and the names of its environment
variables. Changing provider therefore does not reuse an unrelated preference, and rotating a
credential's value does not discard one. Only bounded option and value IDs are saved, never
executable configuration, credentials or a list of models.

A model selector is a select option of category `model`, under whatever ID the agent advertises; an
option without that category is never taken for one, whatever its ID. Restoring waits for fresh
selectors and applies a saved value only if the same selector still offers it. A missing selector
or a removed value leaves the agent's current model. A rejected restoration shows a notice; one that
times out retires the connection, because the model is then unknown. Restoring sends no prompt, and
sending stays unavailable until it has finished. A failed, interrupted or stale selection does not
replace the saved preference. Other settings, including modes and permission choices, are not copied
between conversations.

### Reasoning

Reasoning follows the agent's
[session config options](https://agentclientprotocol.com/protocol/v1/session-config-options).
`thought_level` is a category, not a required option ID or a fixed set of levels: an agent may
advertise other IDs, named levels, budget values or no such selector. Warden sends the ID and value
exactly as advertised, never maps them to low, medium and high, and refreshes the whole list after
the model changes. Configuration an agent keeps outside ACP is neither guessed nor edited.

### The composer footer

Task Chat shows the mode, model and reasoning (`thought_level`) selectors in one row below the
message, in that order, followed by Send or Stop Turn. It shows the first selector of each of those
categories and no other option. Only an agent that uses none of the three categories has its first
three selectors shown instead.

- Selectors and the action share one height. Labels shrink while their chevrons and the action keep
  their size, and a long value is cut short with its full name on hover.
- A picker opens upward, stays within the viewport, works from the keyboard and shows the agent's
  full names, groups and descriptions. Choosing a value returns focus to the message while the
  confirmation is pending. Escape closes the picker and returns focus to its trigger without
  sending or changing the draft.
- A pending change or a running turn closes an open picker. What is displayed is always the state
  the agent confirmed.
- Enter sends, Shift+Enter starts a new line, and Ctrl+Enter or Command+Enter also sends. An IME
  composition never sends.
- Outside slash completion, Tab moves the mode selector to its next value in the agent's order,
  through the same action as the picker.

**More Chat Actions** holds the task and session info and **New Session**. It holds no profile,
setup text or process control.

The layout follows VS Code's
[chat control sizing](https://github.com/microsoft/vscode/blob/9be315fcbf470a87d94d95a04e2f916d1fae5765/src/vs/workbench/contrib/chat/browser/widget/media/chat.css)
and
[responsive picker layout](https://github.com/microsoft/vscode/blob/9be315fcbf470a87d94d95a04e2f916d1fae5765/src/vs/workbench/contrib/chat/browser/widget/input/chatInputPickerResponsiveLayout.ts),
built from the webview's themed primitives.

### Slash commands

`available_commands_update` supplies the agent's slash commands and their input hints. There is no
permanent command button. Typing `/` as the first token of a message opens a filtered list above the
composer while focus stays in the input. The arrow keys move the selection, Enter or Tab completes
it, Escape dismisses it, and Shift+Enter still starts a new line. A composition keystroke neither
completes nor sends, and a path in prose or in an argument does not open the list.

Completing a command replaces only the command token and keeps its arguments and the rest of the
unsent text. The user still sends the message, and Warden never runs command text in a shell.

### Reports from the agent

Thoughts are shown apart from replies. Usage updates show the reported context window and, when
given, the cumulative cost; these are the agent's figures, not Warden's measurements. Notices are
shown while live and are not saved. Context compaction keeps one timeline entry per compaction ID,
accepts replacements and streamed summaries, and saves the summary or the error. Extension metadata
Warden does not know is ignored.

Tool activity also accepts the `_meta` conventions `terminal_output_delta` and `terminal_output`.
An output chunk is appended only when its terminal ID matches the enclosing tool call, the reported
exit code or signal is kept, and the text survives saving and replay. An update that carries only a
status or content does not erase output, and malformed metadata is ignored.

Exit codes and signals are stored as separate, validated fields and shown beside the tool's reported
status in its collapsed row. A nonzero code does not change that status, and output text is never
parsed to guess a result. The generic terminal placeholder disappears when real output arrives,
while the same sentence sent as ordinary output is kept. All of this is a transcript of what the
agent reports; Warden runs and controls no terminal.

When a turn ends or saved history is restored, an activity that never finished shows
**Outcome Unknown** without a spinner. Its last status and output stay stored, and a later turn or a
replay may still supply the final status. A cancellation does not establish that a process ended.

At initialization a task connection announces notices, context compaction, boolean config options
and the `_meta.terminal_output_delta` convention, and no filesystem or terminal capability. Rich
attachments, managing the agent's sessions globally and the experimental version 2 API are out of
scope.

## Ownership, stopping and recovery

### One window per task

A claim that spans windows keeps two extension hosts from opening a connection for the same task. It
covers the connection only: it is not a lock on the user's files or on the agent's tools. A claim is
released by its owner, or taken over once the owning process on the same host has exited; an old
timestamp alone does not displace a live owner. Another window can read the saved history without
taking the connection, and cannot save or archive the record while the claim is held.

### Deleting a task

A confirmed deletion first closes this window's connection for the task, so a late `submit` cannot
reach the user's files, and then removes the task from the saved list. Claims and record saves check
the task while holding the record's metadata lock, so a deleted task cannot get a connection or a
prompt, and its record cannot come back.

While a deletion runs, the chat's draft and position are still captured and anything executable is
blocked. Deleting removes the task's edit list, its conversation record and its archived sessions,
and, for a conversation open in this window, its draft and reading position. The user's files are
left as they are, and histories the agent keeps itself are the agent's.

### Stopping

**Stop Turn** sends `session/cancel` and cancels pending permission requests; Warden still handles
the response to the original prompt. Selecting a process under **Configure ACP → Agent Processes**
closes the connection and ends its process, after a confirmation when a turn is running, and
withdraws a waiting submission.

That list holds this window's live processes only, the workbench connection and the task
conversations, without those already being retired. Ending is tied to the listed PID, so a stale row
cannot end a replacement.

A cancelled response, a finished prompt or an exited process does not prove that every command the
agent started in the background has stopped. Warden does not supervise those commands and kills no
unrelated terminal. Stopping changes neither the user's files nor the conversation nor the edit
list.

### Recovery

Conversation records live outside the user's folder, under `acp/` in the folder's data directory,
bound to their task and profile. A reload or a lost connection keeps the last record and marks
unfinished work as uncertain. Reopening the chat restores its connection, a failed connection alone
never starts a restart loop, and a prompt that may have reached the agent is never sent again.
A record is replaced atomically, with a few retries for brief contention on the file; if replacing
keeps failing, the previous record stays and the error stays visible.

Opening a disconnected or failed chat retires the failed connection and checks the binding and the
profile again. A turn the agent has not settled, including one whose cancellation timed out, is not
a failed connection: showing its chat leaves the process running.

A conversation that a prompt reached, or may have reached, is loaded with `session/load` when the
agent supports it. The replayed updates are history to display, not tools to run or prompts to
send. If loading fails, the record and its session ID are kept, whatever the error says, and
replacing the session is the user's **New Session**. If the agent cannot load, Task Chat blocks
sending and reconnecting for that conversation and offers **New Session**; a saved transcript is not
a promise that the model remembers it. Changing agents also takes an explicit new conversation.

A conversation that no prompt reached is never loaded. Its session holds no context, and an agent
need not have kept a session that received no prompt, or be able to load at all. Such a conversation
has no interrupted turn, and either no messages or only user messages that were cancelled or failed
before they were sent; one with an interrupted turn is always loaded (`acpSessionHasContext` in
`packages/shared/src/acp.ts`, used by the host and by Task Chat). Opening it starts a session with
`session/new` in the same record. The transcript and the draft are kept and
a model chosen there is restored; other selections made before the first message belonged to the
old session and are not carried over. The old session is not closed, and the saved session ID is
replaced only once the new session exists.

**New Session** archives the previous record and keeps the task's edit list. While the new record is
saved and the temporary claim is released, the panel shows **Starting New Session** with connecting
and sending disabled. It becomes disconnected only when that cleanup has finished and then connects
by itself, so a new record cannot race the cleanup. **New Session** is a reset the user asks for,
never a step required before first use.

Renaming a task updates the live binding, the saved record and the Task Chat title. The task's
identity and its agent session stay the same.

## Messages API channel

With `warden.agent` set to `anthropic`, new tasks call the Anthropic Messages API directly
(`packages/vscode/src/edits/agent.ts`), with the model in `warden.anthropicModel` (default
`claude-haiku-5-5`) and the user's own credentials from the environment. Task Chat shows the
conversation through the same view (`packages/vscode/src/edits/api-session.ts`).

There is no profile, agent process, permission request, authentication step or session selector, and
the workbench needs no connection before a task can be created. The model has only the tools Warden
supplies, listed in [Edit lists](edits.md). **Stop Turn** aborts the request in flight. The
transcript is saved under `acp/` like an ACP record, and the model's own context starts again after
the window reloads.

## Implementation and verification

| Layer | Responsibility |
| --- | --- |
| `packages/vscode/src/acp` | Profile validation, the stdio and session lifecycle, task binding, connection ownership, permission answers and saved records |
| `packages/vscode/src/edits` | Edit tools, their MCP server, the instructions, the Messages API agent and its Task Chat session |
| `packages/shared/src/acp.ts` | Conversation models and validated panel actions |
| `packages/webview/src/acp.tsx` | The conversation, tool activity, permission choices and session controls |
| `packages/vscode/src/workbench.ts`, `sidebar.ts` | The task list, native review of a submission and the decision |

Tests use `test/fixtures/acp-agent.mjs`, a child agent built on the SDK that reports updates over
ACP and calls the MCP server it is given. They cover capability negotiation without client tools,
the instructions and their fallback, task routing, permissions and cancellation, declined writes and
commands, connection ownership, interruption and restoring on opening. The packaged extension-host
suite covers the shipped path from creating a task through review to an accepted submission. See
[ACP verification](development.md#acp-verification).

These tests establish what Warden implements. They do not establish that a particular third-party
agent or adapter works: such a claim needs a recorded test of that agent and version, including its
authentication, cancellation and session loading.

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
