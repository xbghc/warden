# Development

Warden is a pnpm workspace containing a VS Code extension, a small engine package for the task
list, shared contracts and the Task Chat webview. Use Node 22+ for development. `pnpm test` also
runs on Node 20 and 24 in CI. The packaged extension is bundled JavaScript; VS Code supplies its
Node runtime.

## Building and testing

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm package:vscode
pnpm check:vscode
pnpm test:vscode
```

`build` and `build:vscode` check the release metadata, then build the extension and its webview.
`build:webview` refreshes just the webview bundle. `package:vscode` builds and writes
`packages/vscode/warden-<version>.vsix`; `check:vscode` verifies that the VSIX holds the manifest,
the bundled entry point, the webview assets, the license and the custom-agent example, and no
sources or native addons. The extension requires VS Code 1.106+ for the Secondary Side Bar
contribution point. The extension manifest owns the release version. The repository root is private
and ships no npm CLI.

| Directory | Responsibility |
| --- | --- |
| `packages/engine` | `TaskStore` and `dataDirectory` (`tasks.ts`), `withFileLock` (`lock.ts`), error codes and process liveness |
| `packages/shared` | Domain types, edit-list records and matching, validated Task Chat actions, diagnostic logging |
| `packages/vscode` | Workbench, native sidebar, agent menu, review documents, ACP connections (`acp/`) and edit tools (`edits/`) |
| `packages/webview` | The Task Chat webview: React and shadcn primitives using packaged resources and VS Code theme colors |
| `test` | Integration tests, the ACP fixture agent (`fixtures/acp-agent.mjs`) and the packaged-host suite (`vscode/suite.cjs`) |

`pnpm typecheck` checks three projects separately: engine, shared and tests; the webview DOM project;
and the extension. `pnpm test` runs vitest in two projects. The unit project holds the colocated
tests in `packages/shared/src`, `packages/engine/src` and `packages/webview/src`. The integration
project holds `test/*.test.ts`: the `test/acp*.test.ts` files start the fixture agent as a real
subprocess, and `test/edit-tools.test.ts` covers the edit tools over ACP, the Messages API agent
against a stubbed client and the edit session. Integration files run one at a time on Windows and
Intel macOS, where they compete for process startup and disk access.

The task list, edit lists and conversation records live in a data directory outside the user's
folder: `$XDG_DATA_HOME/warden/<id>/`, or `~/.local/share/warden/<id>/`. Its layout, validation and
locking are described in [State and security](internals.md#state). The packaged-host launcher sets
`XDG_DATA_HOME` and the store tests pass a directory, so tests never read a developer's own records.
Engine errors keep their lower_snake_case codes through the host.

CI (`.github/workflows/ci.yml`) has four jobs:

- `quality`: release metadata, lint, typecheck, build and the Storybook build, on Linux with Node 22.
- `test`: `pnpm test` on Linux (Node 20, 22 and 24, x64; Node 22, arm64), macOS (arm64 and Intel)
  and Windows.
- `vscode`: packages the VSIX after `quality`, checks it and uploads it as an artifact.
- `extension-host`: runs `pnpm test:vscode` against that VSIX on Linux, Windows and macOS, in VS Code
  1.106.0 and stable.

Verification after each behavior change includes its relevant edge cases: empty or missing state,
interruption and recovery, stale requests, concurrent context changes and replaced resources. Add
regression coverage for missing boundaries and reproduced defects; report the checks run and any
remaining gaps alongside the normal flow. Use real ACP subprocesses and the packaged extension host
when the behavior crosses those boundaries.

`scripts/edit-agent.ts` runs the Messages API agent from a terminal, without VS Code. It reads the
given folder, prints each submission and asks for `y` or feedback:

```sh
node --import tsx scripts/edit-agent.ts <folder> [model]
```

Credentials come from `ANTHROPIC_API_KEY` or an `ant auth login` profile. The model defaults to
`claude-haiku-5-5`. Its edit list is kept under `~/.cache/warden/edits/`, apart from the extension's
data directory. See [Edit lists](edits.md).

## Debugging in VS Code

Open the repository root in VS Code, locally or through Remote SSH, WSL or Dev Containers.
Install dependencies and build the extension in that window's terminal:

```sh
pnpm install
pnpm build
```

Select `Debug Warden` in Run and Debug and press F5. The launch configuration runs
`pnpm build:vscode` before each launch, then loads `packages/vscode` into an Extension Development Host.
In that new window, open a disposable folder to exercise Warden. Keep the source checkout
open in the original window for breakpoints, variables and the Debug Console.

The extension bundle includes source maps for TypeScript breakpoints in `packages/vscode/src`,
`packages/engine/src` and `packages/shared/src`. After changing TypeScript or webview code, stop and
start debugging again to rebuild and reload.

In Remote windows, builds and the workspace extension host run in the remote environment; the
development window appears in the local VS Code client. Use a test folder in that same remote
environment. Source debugging does not require packaging or installing a VSIX. See
[VS Code's remote extension debugging guide](https://code.visualstudio.com/api/advanced-topics/remote-extensions#debugging-using-ssh).

### Diagnostic logs

Open **View → Output → Warden** for the extension's native log channel. It is available even when
ACP setup fails and Workbench is gated. Use **Developer: Set Log Level… → Warden** to select
Debug or Trace, then reproduce the problem. VS Code manages the local log files and their retention;
use **Developer: Open Logs Folder** to locate host logs. In SSH, WSL and container windows, Warden
runs and logs on the workspace extension host. Logs are not uploaded or stored in Warden's data
directory.

- **Info** records activation, the folder being opened, task list changes, agent channel changes,
  edit tool calls, submissions and their withdrawal, review decisions, applied or stale edits,
  ACP connection/session/turn lifetime, declined agent writes, permission waits and disconnect
  requests.
- **Debug** adds ACP startup phases, process IDs, negotiated protocol capabilities, request methods,
  durations, first streamed update, tool status, session restoration, view routing, MCP tool calls
  and each written file.
- **Trace** adds conversation saves and the types of individual ACP updates,
  including ignored foreign-session or stale-connection notifications.
- **Warning/Error** records failures, timeouts, authentication requirements, unexpected exits,
  forced termination and persistence/cleanup problems at every verbosity level that includes them.

`[diagnostic]` lines contain JSON with a timestamp and window `run` ID. Task conversations, ACP
connection attempts, turns, permissions and timed operations have separate correlation IDs.
`operation` pairs each `.start` with its `.end`; `durationMs` uses a monotonic clock.
Outcomes distinguish `ok`, `error`, `timeout`, `cancelled` and `authentication_required`. Filter by
`connection` to inspect one attempt, or by `task` and `turn` to follow a conversation. A start without
an end identifies pending work or an interrupted host. A successful RPC does not imply that the
agent has stopped all child commands.

Routine records contain selected metadata and counts, not prompts, replies, thoughts, tool inputs,
file contents, profile commands/arguments or environment dumps. ACP failures include bounded error
details and recent stderr to explain generic provider errors. Structured payload/credential fields,
known environment secrets and common credential formats are redacted before output. Stderr is
buffered across chunks; oversized lines are dropped whole. Agent-supplied free-form error messages
and stderr can still contain other project-specific context. Logging failures cannot replace the
operation's result.

Task Chat failures also write `[ACP Task Chat]` diagnostics to the extension host's Debug Console,
and the same text is attached to an `acp.failure` record in the Warden output channel. They identify
the task, profile and failed operation, retain the ACP error code and bounded error details, and
include the agent's recent stderr. Credential fields, common token formats and configured secret
environment values are redacted; prompt payloads, executable configuration and stdout are not
deliberately recorded. The panel also shows bounded error details so an `Internal error` response
does not hide its underlying cause.

### Startup performance

Warden automatically writes local `[performance]` JSON lines to **View → Output → Warden**.
Reload the window to capture a fresh activation, then copy the lines from that output channel.
No setting or agent prompt is required. These diagnostics are not uploaded or saved in Warden's data
directory. They contain fixed stage names, generated IDs, timestamps, durations and outcomes; they
omit folder paths, task content, agent commands, credentials and raw error messages.

Each record has `version: 1`, a window activation `run` ID, a numeric `span` ID, an optional `parent`
span, a `stage`, an `event` (`start` or `end`) and a wall-clock `timestamp`. `elapsedMs` measures
time since entry into Warden's `activate`; end records also have `durationMs` and `outcome`.
Durations use a monotonic clock. Outcomes distinguish `ok`, `error`, `timeout`, `cancelled` and
`authentication_required`. A start without an end identifies a pending phase (or an interrupted
host). Logging failures do not fail the measured operation.

- `activation` includes workbench construction and reading the saved task list. It ends before the
  ACP connection starts.
- `acp.connect` includes previous-process cleanup (`acp.cleanup`), process creation (`acp.spawn`),
  protocol negotiation (`acp.initialize`) and empty-session creation (`acp.session.new`). Explicit
  authentication has a separate `acp.authenticate` span. Reconnects get new spans within the run.

These are the only stages (`packages/vscode/src/performance.ts`). On the `acp` channel the automatic
connection is scheduled once the task list has been read. During an uninterrupted automatic startup
with a configured profile, the successful `acp.connect` end record's `elapsedMs` measures activation
entry through ACP readiness, including the 300 ms connection scheduling delay. Later retries also
include the time spent waiting for user action; use `durationMs` to compare connection attempts.
Missing or invalid configuration, and the `anthropic` channel, produce no connection span; inspect
**Warden: Configure ACP** for the configuration state. Authentication-required and failed attempts are not reported
as ready. Nested spans overlap their parent, so do not sum their durations.

This measures extension-host wall time, not VS Code startup before activation, module loading,
visible paint, task-chat connections or CPU usage.

## ACP verification

ACP tests use `test/fixtures/acp-agent.mjs`, an SDK-compatible child agent with no model or
credentials. It speaks ACP over real stdio and calls the MCP server named in its session. Client file
callbacks or Warden-run agent commands would test an unsupported architecture.

`test/acp.test.ts` covers protocol initialization with no client filesystem/terminal capabilities,
streamed updates, permission answers, cancellation, explicit authentication, session loading and its
failures, a new session for a conversation that no prompt reached, stale task bindings and
cross-window connection ownership. Instruction coverage includes
the appended system prompt on creation and restoration, the visible ordinary-message fallback,
renegotiation on reconnect, a task replaced during session setup or persistence, and interrupted
prompts that are not resent. Automatic read approvals cover explicit files in the user's folder,
manual fallback for ambiguous, directory and sensitive targets, replaced roots and files, a disabled
User policy, cancellation during checks and late results after reconnect
(`test/acp-read-permissions.test.ts` holds the request and path rules).
It also covers initial and between-turn configuration, grouped/boolean selectors, mode fallback,
complete selector replacement, command updates, thought streaming, usage and compaction patch semantics,
foreign-session updates and interrupted configuration requests.
Model-preference coverage includes immediate saves, new-task defaults, independent resumed choices,
profile replacement, credential rotation, invalid stored values, unavailable choices, rejected and
timed-out restoration, a task replaced during selection and disconnection during restoration.

The other files each cover one module: `acp-readiness` (the workbench connection: kept alive without
a prompt, missing executable, authentication, cancelled and replaced attempts, unexpected exit),
`acp-storage` (records, archives, atomic replacement and owner claims), `acp-profiles` (profile
parsing and the bundled example), `agent-menu` (the Configure ACP rows of each state), `acp-draft`
(draft synchronization), `acp-diagnostics` (redaction and bounds), `acp-model-preferences`, `acp-tool-output` (terminal output and exit codes)
and `chat-file-reference` (file links).

`test/edit-tools.test.ts` covers the edit tools end to end: the MCP server reached by the fixture
agent, a rejection comment returned as the `submit` result, a pending submission withdrawn when the
agent process goes away, and the agent's own write and command requests declined. For the Messages
API agent it covers reading and proposing, reading original content after edits were added, a
stopped turn, tool failures, API errors, truncated edits and runaway loops. For the edit session it
covers all-or-nothing applying, stale edits, the retry limit, persistence, parallel calls and refused
paths.

Interrupted prompts must not be resent automatically, and cancel must not claim that all agent-owned
background commands have stopped. These checks do not validate a third-party authenticated agent;
record the exact agent/adapter version and supported features before making a vendor-specific
compatibility claim. See [ACP design](acp-design.md).

## UI verification

Use a disposable folder and isolated state, never a user's checkout. Native UI is verified in a real
extension host against the packaged VSIX; Task Chat component states are checked in
[Storybook](#storybook). A Task Chat rule that decides what the user can do is also pinned by a
rendered test beside the component (`packages/webview/src/acp.test.tsx`: which disconnected
conversations may reconnect); these render to static markup under the `unit` project.

```sh
pnpm package:vscode
pnpm test:vscode            # Linux without a display: xvfb-run -a pnpm test:vscode
```

`pnpm test:vscode` (`scripts/test-vscode.mjs`) requires an existing VSIX, unpacks it into a temporary
directory and tests those packaged bytes. It never substitutes a source build. The launcher creates
a temporary folder containing one `README.md`, points `XDG_DATA_HOME` at a temporary data directory,
starts VS Code with its own user-data and extensions directories and removes everything afterwards.
`WARDEN_VSCODE_VERSION` selects the host (default `1.106.0`); `VSCODE_EXECUTABLE_PATH` selects an
existing executable. Set `WARDEN_VSCODE_ARTIFACTS` to keep the renderer and Warden logs; CI uploads
them. After the host exits, the launcher fails on Warden tree errors in the renderer log, even when
the suite itself passed, and prints recent Warden diagnostics after a failed run.

The host runs one suite, `test/vscode/suite.cjs`, with the fixture agent configured as the ACP
profile. It checks, in order:

- the workbench is hidden and the agent menu shows **Not Configured** until an agent is ready;
- a connection that fails is announced by one notification offering **Connect ACP**, and rendering
  again does not repeat it;
- the ACP connection after a profile is saved;
- task creation: the trimmed title, Task Chat in the sidebar, `session/new` with the user's folder
  as cwd and one MCP server, and the two agent processes counted in the agent menu;
- review: a submission changes no file, the task expands into its files, and the native diff shows
  the user's file against a read-only snapshot (an empty original for a new file);
- rejection: dismissing the comment input decides nothing, and a comment is returned to the agent
  as the `submit` result;
- accepting after the user changed a file applies nothing and reports the unmatched edit;
- an unsaved editor on a target file blocks acceptance and leaves the submission waiting;
- acceptance writes every file, marks the task `applied`, closes the agent session and refuses a
  further session, including when only the saved status records the acceptance;
- ordering with **Move Task Up**, and deletion with a declined and a confirmed prompt, which ends
  the conversation and leaves the user's files unchanged;
- a `TODO` comment carries the **Implement with Warden** CodeLens while an identifier named `TODO`
  does not, running it creates a task with a draft naming the file and line and changes no file,
  and a lens whose comment has gone creates nothing;
- branches: a task records the checked-out branch, a checkout is noticed without a command, tasks of
  another branch move into that branch's group and refuse messages, **Move Task to Current Branch**
  brings one back, and a submission waiting on another branch cannot be accepted there, writes
  nothing, keeps waiting and is accepted once its branch is checked out again.

The suite replaces the native title, comment, confirmation and failure-notification prompts with
fixed answers, and never opens the agent picker; their
VS Code dialogs are not driven. Report what was covered and any gap when a change touches behavior
outside this list.

## Storybook

```sh
pnpm storybook
pnpm build:storybook
```

Storybook lives in `packages/webview` and serves on `127.0.0.1:6006`. `src/acp.stories.tsx` holds
Task Chat states (connection, permissions, session controls, slash commands, long history, narrow
sidebars) and `src/components/ui/Primitives.stories.tsx` the shared primitives. Stories render from
fixed models and start no agent. CI builds Storybook in its `quality` job, and the
`Deploy Storybook to GitHub Pages` workflow publishes it on each push to `main`.

## UI components

Prefer native VS Code TreeView, inputs, pickers, editors and output for ordinary interactions.
Task Chat is the one webview. Use Storybook for its states, not to recreate native controls.
Reuse the shadcn primitives in `packages/webview/src/components/ui`. Theme values come from VS Code
variables, with neutral fallbacks for Storybook. Keep keyboard alternatives for drag operations and
accessible names on controls. The webview has a strict CSP and no direct filesystem, shell or
arbitrary VS Code command bridge.

## Release

Finished work that passed its checks is released without waiting for a request; see the
[Git workflow](../AGENTS.md#git-workflow). The extension manifest holds the version; the repository
root is a private workspace that publishes nothing to npm.

1. Change the version in `packages/vscode/package.json` and in the installation example of
   `README.md`.
2. Run `pnpm check:release`, which validates the release metadata.
3. Commit `Release X.Y.Z`, tag `vX.Y.Z`, and push `main` and the tag.
4. Follow CI for that commit and the Marketplace publication to completion.

Only a `vX.Y.Z` tag publishes `xbghc.warden`. The tag starts `.github/workflows/publish.yml`, which
runs the whole CI workflow, downloads the VSIX that passed it and publishes that file through the
`vscode-marketplace` Entra federated identity. A manual run of the workflow only checks that
Marketplace authentication works. Never publish from a local machine.
