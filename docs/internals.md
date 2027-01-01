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
| `runs/<taskId>.json` | Stateless task prompt, the plan file the task was started from (`planFile`, if any), candidate slots, phase (`running`, `review`, `stopped`, `rejected`, `no_submission`, `failed`), worker PID/token, persisted submission summary and queued comments | `RunStore` in `packages/engine/src/runs.ts` |
| `edits/<taskId>.json` (or `edits/<taskId>.run-<N>.json` in Multi-Run) | A task or candidate run's edit list, `{ schemaVersion: 1, nextId, records }` | `fileEditStore` in `packages/engine/src/edits/session.ts` |

A task is `{ id, title, createdAt, agent, status, branch }`. `agent` is `{ kind: 'acp' }` or
`{ kind: 'anthropic', model }`; `status` is `open` or `applied`; `branch` is the branch name checked
out at creation, or null. A version 2 file, which recorded no branch, is read with every task on no
branch and saved as version 3 by the next change. The edit list is a separate file keyed by the
task, so the task list stays small and no value is stored twice. Warden saves no chat transcript.

Every change to `tasks.json` re-reads the file under a lock, validates it and replaces it with an
atomic rename. A file that fails validation is reported as `state_invalid` and is never overwritten.
The edit list is validated on load and replaced atomically after every tool call that changes it.
Both replacements retry briefly when Windows refuses the rename because a reader has the file open
(`replaceFile` in `packages/engine/src/atomic.ts`).

`withFileLock` (`packages/engine/src/lock.ts`) is a directory created with `mkdir`, holding its
owner's process id. A waiter reclaims a lock whose owner has exited (comparing the lock's
modification time against host boot and OS process start time), or one that never recorded a valid
owner within two seconds, by renaming it away first, so two waiters cannot both reclaim it. A lock
held by a live process is reported as `operation_locked` after five seconds. Accepting a submission
serializes per folder under `apply.lock`, then `runs/<taskId>.json.lock` and `tasks.json.lock`.

Review snapshots and composer input history (`warden.inputHistory`) live in VS Code's own workspace
storage. Snapshots that no open tab refers to are removed at startup.

Persisted `Ready for Review` submissions (`runs/<taskId>.json` + `edits/<taskId>.json`) survive
window reloads and process exits, and are shared live across the CLI, VS Code and Neovim through
`DataDirectoryWatcher`. When an agent calls `submit`, its proposal turn finishes and its agent
process closes immediately. If an active `running` worker process crashes or exits when a window
closes before calling `submit`, `RunStore.loadReconciled` checks the recorded worker PID and start
time (`processExited` in `packages/engine/src/liveness.ts`) and marks the interrupted candidate
`failed`; reopening Warden resumes no interrupted agent turn. Stopping a task from any front end updates `runs/<taskId>.json` under lock; in-process shared hosts
(VS Code, `warden rpc`, `warden --wait`) and Windows workers observe the disk transition and abort
only that candidate's `AcpSession` / `ApiSession`, while dedicated detached POSIX `warden __worker`
processes also receive `SIGTERM`.

## Security model

**What reaches the user's files.** Only `applyEditList` (`packages/engine/src/edits/session.ts`)
writes, and only after the user explicitly accepted that submission (`Accept` in VS Code or Neovim,
or `warden accept` in the CLI). Acceptance reads every target directly from disk, matches every
saved edit again with zero model calls, and writes nothing if one fails.
New workspace files are created with an exclusive flag, so a file that appeared in the meantime is
not replaced. If a write fails midway the error names the files already written; there is no
rollback.

**Paths.** Tool paths are relative to the user's folder (`resolveInRoot`). Virtual `warden:*` scheme
URIs and paths that leave the folder, have an existing parent that resolves outside it through a
symlink, or contain any lexical or post-`realpath` segment naming `.git` (case-insensitively,
including Windows trailing-dot and `git~*` aliases) are refused. The read tools of the `anthropic`
channel use `resolveInRoot` and `lstat` (never following symlinks).

**What the agent can do.** On the `anthropic` channel the model has eight tools and nothing else:
read a file, list files, search files, `set_title` and the four edit tools. On the `acp` channel the
agent process is the user's own tool with its own file and command tools; Warden cannot remove them.
It declines the permission requests it receives for edits, deletions, moves and commands, which
stops an agent that asks first and does not stop one that does not. Select the agent's read-only or
ask-first mode. Warden does not sandbox the process.

**Tool permissions.** There are no interactive permission dialogs. On the `acp` channel Warden
approves its own five MCP tools (`add_edit`, `add_file`, `remove_edit`, `submit`, `set_title`) once,
declines mutating and command requests (`edit`, `delete`, `move`, `execute`, diff and terminal
content), and approves other tools once only when matched by the profile's `allowedTools` or
`warden.acpAllowedTools` (`["*"]` by default) after validating the task binding. Persistent approvals
(`allow_always`) are never selected, and an invalid allowlist setting fails closed.

**The checked-out branch.** Warden reads the `HEAD` file of the folder's repository, following the
pointer file of a linked worktree, and watches that directory for a replaced `HEAD`. It reads nothing
else there, writes nothing there and runs no Git command. A repository it cannot read is treated as
none. The branch name decides only which tasks offer decisions; it is not a security boundary.

**TODO comments.** The **Implement with Warden** CodeLens reads the text of documents VS Code has
already opened, in the extension host, to find `TODO` and `FIXME` comments. Running it pre-fills the
composer with a prompt carrying the file path, line number and that comment line; nothing is saved
or started until the user sends it. No file is written until a submission is accepted.

**Plans.** Warden reads a `.d2` file of the user's folder when the user opens it as a plan or names
it to `warden plan`, and passes the text of a started step, its groups, the notes that concern it
and the labels of the other steps to the agent. It never writes the file and saves nothing about the
steps. The run record of a task started there keeps the plan's path, so that `EditSession` refuses
edits to it in the first turn and in every revision.

**The plan's picture.** The VS Code extension and `warden rpc` draw an open plan by running the
user's own `d2`, and `warden rpc` also `rsvg-convert` or ImageMagick
(`packages/engine/src/plan-picture.ts`). Each is looked up and started with the reduced `PATH`
described under [the diff renderer](#security-model), so nothing the folder supplies is run. The
plan goes in through a pipe, behind one class that colors done steps, and the picture comes out
through one; Warden writes no temporary file. D2 runs in the plan's directory, because imports are
relative to it, and does what the plan asks: it reads imported files and fetches icons given as
URLs. The webview's content security policy lets the picture run no script and load nothing. Each
program is stopped after 20 seconds.

**The MCP endpoint.** The edit tools reach an ACP agent through a Unix socket in a directory only
the user can enter, or a randomly named pipe on Windows. The agent starts a relay that copies bytes
between its stdio and that socket. Anything that can connect to the socket while the task runs can
call Warden's tools for that task; it can propose and submit, and cannot apply. The socket is
closed and removed as soon as the task's run ends.

**Executable configuration.** Agent commands, the channel, session options, tool allowlists and
Multi-Run candidate slots (`multiRunAgents`) come only from user-level configuration:
`~/.config/warden/config.jsonc` (or `config.json`, `$XDG_CONFIG_HOME/warden/`, or an explicit
`--config` path in the CLI), shared across VS Code, the CLI and `warden rpc`, falling back to
global VS Code User / Remote User settings when no Warden config file exists. **Open Config** in VS
Code creates `~/.config/warden/config.jsonc` with mode `0600` (and directory `0700`) using an
exclusive write so an existing file is never overwritten, and writes no agent presets. A folder's
own settings cannot supply a command, an agent channel, a model, Multi-Run prompts or tool
approvals.

**The diff renderer.** `warden diff` on an interactive terminal pipes the review text to `delta`
when it finds that executable in the user's `PATH` (`packages/cli/src/pager.ts`). Nothing the folder
supplies may be run on the way, so Warden reduces `PATH` itself: only absolute entries count
(Windows would search the current directory first, and a relative entry leads into the folder
anywhere), and a directory that lies in the folder or resolves into it is left out, as when `npx`
or `pnpm exec` put the folder's `node_modules/.bin` in `PATH`. `delta` is looked up in that reduced
path, an executable that resolves into the folder is passed over, and delta receives the reduced
path as its own, because it looks up its pager (`less`) there. delta also takes options from the
Git configuration of the repository it is started in, and `[delta] pager` there names a command to
run, so Warden starts it in the user's home directory: it reads the user's own Git configuration
and never the folder's `.git/config`. The home directory and the folder are compared by their real
paths; when the folder is the home directory or holds it, delta is not used. delta and its pager
receive only the text Warden sends; file hyperlinks, if the user turned them on in delta, therefore
resolve against the home directory. If delta does not end with success, Warden prints the review
itself. Nothing is launched when the output is piped, colors are off or `--json` is passed, and
neither `warden rpc` nor the VS Code extension launches it.

**Credentials.** Each entry in `modelProviders` resolves credentials from its configured `"apiKey"`
first and then from the environment variable named by `"envKey"` (falling back to the Anthropic
SDK's default lookup on the built-in `anthropic` provider, and allowing unauthenticated loopback
endpoints such as local Ollama or vLLM when neither is set). Any `"apiKey"`, `"headers"` and ACP
profile `"env"` values are automatically redacted from diagnostic logs.

**Content sent to a model.** Task descriptions, `TODO` comments and file content the agent reads
leave the machine through the chosen channel. Warden does not scan files for secrets.
