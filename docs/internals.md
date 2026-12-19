# State and security

Warden keeps its records outside the user's folder and writes inside it only when a submission is
accepted. It does not call Git.

## State

All records for one folder live in one data directory:
`$XDG_DATA_HOME/warden/<id>/`, or `~/.local/share/warden/<id>/`, where `<id>` is the first twelve
hex digits of the SHA-1 of the folder path.

| Path | Content | Written by |
| --- | --- | --- |
| `tasks.json` | `{ schemaVersion: 3, tasks: Task[] }` in the user's order | `TaskStore` in `packages/engine/src/tasks.ts` |
| `edits/<taskId>.json` | The task's edit list, `{ schemaVersion: 1, nextId, records }` | `fileEditStore` in `packages/vscode/src/edits/session.ts` |
| `acp/` | Conversation records, connection claims and archives per task | `AcpSessionStorage` in `packages/vscode/src/acp/storage.ts` |

A task is `{ id, title, createdAt, agent, status, branch }`. `agent` is `{ kind: 'acp' }` or
`{ kind: 'anthropic', model }`; `status` is `open` or `applied`; `branch` is the branch name checked
out at creation, or null. A version 2 file, which recorded no branch, is read with every task on no
branch and saved as version 3 by the next change. The edit list and the conversation
are separate files keyed by the task, so the task list stays small and no value is stored twice.

Every change to `tasks.json` re-reads the file under a lock, validates it and replaces it with an
atomic rename. A file that fails validation is reported as `state_invalid` and is never overwritten.
The edit list is validated on load and replaced atomically after every tool call that changes it.
Both replacements retry briefly when Windows refuses the rename because a reader has the file open
(`replaceFile` in `packages/engine/src/atomic.ts`).

`withFileLock` (`packages/engine/src/lock.ts`) is a directory created with `mkdir`, holding its
owner's process id. A waiter reclaims a lock whose owner has exited, or one that never recorded an
owner within two seconds, by renaming it away first, so two waiters cannot both reclaim it. A lock
held by a live process is reported as `operation_locked` after five seconds.

Drafts, the chat view position and review snapshots are window state in VS Code's own storage.
Review snapshots that no open tab refers to are removed at startup.

State that does not survive a window reload: a waiting submission (the agent's `submit` call ends
with its process; the edit list is kept), and the model context of an `anthropic` conversation
(the visible transcript is kept, the next message starts a fresh context).

Earlier formats are not read or migrated. A conversation record saved by version 1.1 or earlier
names the user's folder `repository` and is rejected: its Task Chat does not open, and the way out is
to delete the task or the record under `acp/`. Data from versions before the edit-list model is not
read either.

## Security model

**What reaches the user's files.** Only `EditSession.apply` writes, and only after the user accepted
that submission. It reads every target, matches every edit again and writes nothing if one fails.
New files are created with an exclusive flag, so a file that appeared in the meantime is not
replaced. If a write fails midway the error names the files already written; there is no rollback.

**Paths.** Tool paths are relative to the user's folder (`resolveInRoot`). A path is refused when it
leaves the folder, when an existing parent resolves outside it through a symlink, or when it names
`.git`. The read tools of the `anthropic` channel use the same check.

**What the agent can do.** On the `anthropic` channel the model has seven tools and nothing else:
read a file, list files, search files, and the four edit tools. On the `acp` channel the agent
process is the user's own tool with its own file and command tools; Warden cannot remove them. It
declines the permission requests it receives for edits, deletions, moves and commands, which stops
an agent that asks first and does not stop one that does not. Select the agent's read-only or
ask-first mode. Warden does not sandbox the process.

**Reads.** With `warden.acpAutoApproveReads` on, an ACP agent's request to read explicit existing
files inside the user's folder is approved once, after checking that each path resolves inside the
folder, is a regular file with one link and is not a known credential name. Directory reads and
everything else stay with the user.

**The checked-out branch.** Warden reads the `HEAD` file of the folder's repository, following the
pointer file of a linked worktree, and watches that directory for a replaced `HEAD`. It reads nothing
else there, writes nothing there and runs no Git command. A repository it cannot read is treated as
none. The branch name decides only which tasks take messages and decisions; it is not a security
boundary.

**TODO comments.** The **Implement with Warden** CodeLens reads the text of documents VS Code has
already opened, in the extension host, to find `TODO` and `FIXME` comments. Running it saves a task
and puts the file path, line number and that one comment line into the task's draft. Nothing reaches
a model until the user sends the draft, and no file is written.

**The MCP endpoint.** The edit tools reach an ACP agent through a Unix socket in a directory only
the user can enter, or a randomly named pipe on Windows. The agent starts a relay that copies bytes
between its stdio and that socket. Anything that can connect to the socket can call the four tools
for that task; it can propose and submit, and cannot apply.

**Executable configuration.** Agent commands come only from User or Remote User settings. A folder's
own settings cannot supply a command, an agent channel or a read policy.

**Credentials.** The `anthropic` channel uses the Anthropic SDK's default credential lookup in the
extension host environment. Warden stores no key. ACP profile environment values are kept out of
diagnostic logs.

**Content sent to a model.** File content the agent reads leaves the machine through the chosen
channel. Warden does not scan files for secrets.
