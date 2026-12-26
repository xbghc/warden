# Edit lists

The agent proposes edits against the user's own files, and nothing is written until the user accepts
a submission. [Workflow](workflow.md) describes the loop and [VS Code](vscode.md#review) the review
surface; this page defines the edit list, its tools and where each part is implemented.

## Model

An edit list holds numbered records. An `edit` record is a path, the original text and its
replacement; a `file` record is a path and the complete content of a new file. Every record is
written against the file as the user has it. Adding a record never changes what the agent reads,
so later records are not written against earlier ones. Deleting files is not supported.

Adding an edit requires its original text to occur exactly once in the file and not to overlap
another record's text in the same file; the error names the overlapping record. Numbers are never
reused. After five consecutive rejected additions the list refuses further additions until user
feedback from a submission decision arrives.

## Agent tools

| Tool | Input | Result |
| --- | --- | --- |
| `set_title` | `title` | Sets a concise task title (3 to 8 words, in the language of the request) |
| `read_plan` | none | Current branch Markdown plan, or a notice when no plan exists yet |
| `add_edit` | `path`, `old_text`, `new_text` | Current edits, one line each: number, path, first line of the original text |
| `add_file` | `path`, `content` | Current edits; fails if the path exists |
| `remove_edit` | `id` | Current edits; removes either kind of record |
| `submit` | `summary`, optional `title` | Returns only after the user decides |

`submit` stays pending while the user reviews. A comment from the user returns to the running turn
as the result and keeps the list. A rejection sends nothing back: the agent session is closed and
the list is removed. An acceptance matches every record again in the files as they are
then. If all still match exactly once, Warden writes them and the task is finished; otherwise
nothing is written and the result names each record that no longer applies so the running turn can
redo it. There is no three-way merge and there are no conflict markers. The list cannot change
while a submission is pending. If the agent cancels the call or its process exits, the submission
is withdrawn.

## Two ways to reach a model

The edit list does not depend on how the model is reached. `EditSession` takes tool calls from
either of two transports.

**Messages API.** `EditAgent` calls the Anthropic Messages API and runs the loop itself. The model
has nine tools and nothing else: `read_file`, `list_files`, `search_files` and the six above.
It cannot write a file or run a command, because no such tool exists. `submit` is an ordinary
awaited call with no timeout. Accepting a submission ends the loop without another request.
`ApiSession` runs one task turn for the workbench, and `scripts/edit-agent.ts` runs the agent from
a terminal.

**ACP.** An ACP agent owns its tools, and the protocol lets a client add tools only as MCP servers
named in `session/new`. `EditToolServer` listens on a local socket inside a directory private to
the user (a randomly named pipe on Windows) and offers the agent a stdio MCP entry that relays
bytes to that socket. `AcpSessionOptions.tools` passes the entry and the instructions to a session.

Warden approves its own six MCP tools and any non-mutating tools matched by
`warden.acpAllowedTools` (or the profile's `allowedTools`), and answers permission requests for
edits, deletions, moves and commands with the one-time rejection the agent offers, or cancels them
when it offers none. That stops an agent that asks before writing. It does not stop one configured
to write without asking, so the agent's read-only or ask-first mode still has to be selected. How
long an agent waits for an MCP tool result is the agent's setting too: a waiting `submit` can time
out there unless that limit is raised.

Paths are relative to the user's folder, except the reserved virtual path `warden:plan.md`, which
targets the external Markdown plan for the task's branch (`PlanStore`) so planning and checking off
`- [x]` steps share the same atomic review and apply rules without writing untracked files into the
repository. Paths that leave the user's folder, pass through a symlink that leaves it, or name Git
metadata are refused. The list is saved after every change and validated when loaded. Accepted edits
are written directly to the target files on disk.

| Layer | Responsibility |
| --- | --- |
| `packages/shared/src/edits.ts` | Records, matching, overlap checks, summary and the all-or-nothing plan |
| `packages/shared/src/plan.ts` | `warden:plan.md` helpers and fence-aware GFM checklist parsing |
| `packages/engine/src/plan-store.ts` | External branch-scoped Markdown plan storage under lock |
| `packages/engine/src/edits/session.ts` | Tool definitions, file access, persistence, the retry limit, review hand-off and applying |
| `packages/engine/src/edits/agent.ts` | Messages API loop and the read tools |
| `packages/engine/src/edits/api-session.ts` | One-turn Messages API task session for the workbench and CLI |
| `packages/engine/src/edits/preview.ts` | What accepting would write, for the review diffs |
| `packages/engine/src/edits/mcp.ts` | MCP server and its stdio relay for ACP agents |
| `packages/engine/src/edits/instructions.ts` | Instructions given to the model |
| `packages/engine/src/acp/read-permissions.ts` | Deterministic tool approvals and declining an ACP agent's own writes and commands |
| `packages/cli/src/runner.ts`, `diff.ts` | Terminal task runs, unified diff rendering and interactive accept/reject decisions |
| `packages/vscode/src/acp/conversations.ts` | VS Code task runs, one edit session per task, review hand-off and stopping |
| `packages/vscode/src/workbench.ts` | VS Code task launch, stop and review commands: diff, accept, reject |
