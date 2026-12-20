# Development

Warden is a pnpm workspace containing a VS Code extension (with a framework-free `--vscode-*`
themed workbench card webview), a small engine package for the task list, and shared domain
contracts. Use Node 22+ for development. `pnpm test` also runs on Node 20 and 24 in CI. The
packaged extension is bundled JavaScript; VS Code supplies its Node runtime.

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

`build` and `build:vscode` check the release metadata and bundle the extension (`dist/extension.cjs`)
and its workbench card view (`dist/webview.js` and `dist/webview.css`). `package:vscode` builds and
writes `packages/vscode/warden-<version>.vsix`; `check:vscode` verifies that the VSIX holds the
manifest, the bundled entry point, the workbench webview assets (without Node globals), the license
and the custom-agent example, and no sources or native addons. The extension manifest owns the
release version. The repository root is private and ships no npm CLI.

| Directory | Responsibility |
| --- | --- |
| `packages/engine` | `TaskStore` and `dataDirectory` (`tasks.ts`), `withFileLock` (`lock.ts`), branch detection, error codes and process liveness |
| `packages/shared` | Domain types, edit-list records and matching, `TODO` parsing, task ordering and diagnostic logging |
| `packages/vscode` | Workbench card view (`webview/`), sidebar provider, agent menu, review documents, ACP connections (`acp/`) and edit tools (`edits/`) |
| `test` | Integration tests, the ACP fixture agent (`fixtures/acp-agent.mjs`) and the packaged-host suite (`vscode/suite.cjs`) |

`pnpm typecheck` checks engine, shared and tests, then the extension. `pnpm test` runs vitest in
two projects. The unit project holds the colocated tests in `packages/shared/src` and
`packages/engine/src`. The integration project holds `test/*.test.ts`: the `test/acp*.test.ts`
files start the fixture agent as a real subprocess, and `test/edit-tools.test.ts` covers the edit
tools over ACP, the Messages API agent against a stubbed client and the edit session. Integration
files run one at a time on Windows and Intel macOS, where they compete for process startup and disk
access.

The task list and edit lists live in a data directory outside the user's folder:
`$XDG_DATA_HOME/warden/<id>/`, or `~/.local/share/warden/<id>/`. Its layout, validation and locking
are described in [State and security](internals.md#state). The packaged-host launcher sets
`XDG_DATA_HOME` and the store tests pass a directory, so tests never read a developer's own
records. Engine errors keep their lower_snake_case codes through the host.

CI (`.github/workflows/ci.yml`) has four jobs:

- `quality`: release metadata, lint, typecheck and build, on Linux with Node 22.
- `test`: `pnpm test` on Linux (Node 20, 22 and 24, x64; Node 22, arm64), macOS (arm64 and Intel)
  and Windows.
- `vscode`: packages the VSIX after `quality`, checks it and uploads it as an artifact.
- `extension-host`: runs `pnpm test:vscode` against that VSIX on Linux, Windows and macOS, in VS Code
  1.106.0 and stable.

Verification after each behavior change includes its relevant edge cases: empty or missing state,
interruption, early stopping, no-submission turns, stale requests, concurrent branch changes and
replaced resources. Add regression coverage for missing boundaries and reproduced defects; report
the checks run and any remaining gaps alongside the normal flow. Use real ACP subprocesses and the
packaged extension host when the behavior crosses those boundaries.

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
`packages/engine/src` and `packages/shared/src`. After changing TypeScript code, stop and start
debugging again to rebuild and reload.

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
  ACP connection/session/turn lifetime, declined agent tools, stop requests and disconnect requests.
- **Debug** adds ACP startup phases, process IDs, negotiated protocol capabilities, request methods,
  durations, first streamed update, tool status, automatic tool approvals, MCP tool calls and each
  written file.
- **Trace** adds the types of individual ACP updates, including ignored foreign-session or
  stale-connection notifications.
- **Warning/Error** records failures, timeouts, authentication requirements, turns ending without
  submitting, unexpected exits and forced termination at every verbosity level that includes them.

`[diagnostic]` lines contain JSON with a timestamp and window `run` ID. Task runs, ACP connection
attempts, turns and timed operations have separate correlation IDs. `operation` pairs each `.start`
with its `.end`; `durationMs` uses a monotonic clock. Outcomes distinguish `ok`, `error`, `timeout`,
`cancelled` and `authentication_required`.

Routine records contain selected metadata and counts, not prompts, replies, thoughts, tool inputs,
file contents, profile commands/arguments or environment dumps. ACP failures write `[ACP Task]`
diagnostics to the extension host's Debug Console and attach bounded, redacted error details and
recent stderr to an `acp.failure` record in the Warden output channel.

### Startup performance

Warden automatically writes local `[performance]` JSON lines to **View → Output → Warden**.
Reload the window to capture a fresh activation, then copy the lines from that output channel.

- `activation` includes workbench construction and reading the saved task list. It ends before the
  ACP connection starts.
- `acp.connect` includes previous-process cleanup (`acp.cleanup`), process creation (`acp.spawn`),
  protocol negotiation (`acp.initialize`) and session creation plus configured option validation
  (`acp.session.new`). Explicit authentication has a separate `acp.authenticate` span. Reconnects
  get new spans within the run.

## ACP verification

ACP tests use `test/fixtures/acp-agent.mjs`, an SDK-compatible child agent with no model or
credentials. It speaks ACP over real stdio and calls the MCP server named in its session.

- `test/acp.test.ts` covers protocol initialization with no client filesystem/terminal capabilities,
  appended system-prompt instructions and the user-message fallback, configured `mode`, `model`,
  `thoughtLevel` and `configOptions` application and validation, deterministic permission approvals
  and rejections from `allowedTools`, cancellation, hung subprocess termination and failure
  redaction.
- `test/acp-readiness.test.ts` covers the workbench connection, authentication, configured option
  validation on connect, cancelled/replaced attempts and unexpected exits.
- `test/acp-profiles.test.ts` covers profile and `allowedTools` parsing and the bundled example.
- `test/acp-read-permissions.test.ts` covers deterministic permission rules for Warden edit tools,
  mutating requests and `allowedTools` patterns.
- `test/acp-diagnostics.test.ts` covers redaction and bounds.
- `test/agent-menu.test.ts` covers the Configure ACP rows of each state.
- `test/edit-tools.test.ts` covers the edit tools over ACP, the Messages API agent and `EditSession`.

## UI verification

Use a disposable folder and isolated state, never a user's checkout. The workbench card view and
native prompts/diffs are verified in a real extension host against the packaged VSIX:

```sh
pnpm package:vscode
pnpm test:vscode            # Linux without a display: xvfb-run -a pnpm test:vscode
```

`pnpm test:vscode` (`scripts/test-vscode.mjs`) requires an existing VSIX, unpacks it into a temporary
directory and tests those packaged bytes. After the host exits, the launcher fails on Warden errors
in the renderer log, even when the suite itself passed, and prints recent Warden diagnostics after
a failed run.

The host runs `test/vscode/suite.cjs` with the fixture agent configured as the ACP profile. It
checks:

- the workbench resolves its strict-CSP webview with the **Configure ACP** setup card and the agent
  menu shows **Not Configured** until an agent is ready;
- a connection that fails is announced once by a notification offering **Connect ACP**;
- the ACP connection after a profile is saved;
- immediate execution from the inline composer card (and **New Task**): trimmed title, `session/new`
  in the user's folder with the MCP edit tools, and two running processes in the agent menu;
- review card: **Ready for Review** pill, submission summary, changed-file list (`Edited` / `New`),
  view badge, native diff against a read-only snapshot, and unchanged files until acceptance;
- rejection and inline diff comments: commenting on either side of a review diff immediately sends
  file, line range and quoted code to the waiting agent, comments added while the agent is working
  queue on the running card (with cancellation before dispatch) and flush automatically on the next
  `submit` while open diff snapshots refresh live, dismissing the Command Palette comment box
  decides nothing, and inline card rejection also returns feedback to the running agent;
- stale acceptance after the user changed a file applies nothing, surfaces `Edit #1 cannot be
  applied` on the review card, and lets the running agent repair and resubmit;
- an unsaved editor on a target file blocks acceptance, shows a notice on the review card, and
  leaves the submission waiting;
- acceptance writes every file, moves the task to the **Applied** tab and closes the task's agent
  process;
- **Stop** during startup and during a running turn ends the task's process and renders a
  **Stopped** card;
- a turn that finishes without calling `submit` closes its process and renders a **No Submission**
  card displaying the agent's reply;
- ordering (`move-task` / **Alt+Up**), and deletion with a declined and a confirmed prompt, stopping
  a running agent and leaving the user's files unchanged;
- **Implement with Warden** on a `TODO` comment immediately runs and submits edits, while an
  identifier named `TODO` gets no lens and a stale lens creates nothing;
- branch isolation: tasks record the checked-out branch, checkouts are noticed automatically,
  other-branch tasks move into the **Branches** tab without offering review decisions, and
  **Move here** (`move-task-to-branch`) moves a task to the checked-out branch.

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
