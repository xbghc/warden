# Development

Warden is a pnpm workspace containing a VS Code extension (with a framework-free `--vscode-*`
themed workbench card webview), a Neovim 0.10+ Lua plugin (`packages/nvim`), a standalone
command-line package (`@xbghc/warden`), a shared headless engine package, and shared domain
contracts. Use Node 22+ for development. `pnpm test` also runs on Node 20 and 24 in CI. Both the
published CLI tarball and the packaged VS Code extension ship self-contained bundled JavaScript.

## Building and testing

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm check:cli
pnpm test
pnpm test:nvim
pnpm package:vscode
pnpm check:vscode
pnpm test:vscode
```

`build` checks the release metadata and bundles both the CLI (`packages/cli/dist/cli.cjs`) and the
extension (`packages/vscode/dist/extension.cjs`, `webview.js` and `webview.css`). `check:cli`
packs `@xbghc/warden` with `npm pack`, extracts the tarball outside the workspace, and verifies an
end-to-end ACP task loop with zero external runtime dependencies. `package:vscode` builds and
writes `packages/vscode/warden-<version>.vsix`; `check:vscode` verifies that the VSIX holds the
manifest, the bundled entry point, the workbench webview assets (without Node globals), the license
and the custom-agent example, and no sources or native addons. `packages/cli/package.json` and
`packages/vscode/package.json` carry the same release version; the repository root remains private.

| Directory | Responsibility |
| --- | --- |
| `packages/engine` | `TaskStore` (`tasks.ts`), `RunStore` and `DataDirectoryWatcher` (`runs.ts`), stateless turn and decision coordinator (`coordinator.ts`), `withFileLock` (`lock.ts`), branch detection, plan steps and pictures (`plan.ts`, `plan-picture.ts`), lookup of the user's own programs (`executables.ts`), error codes, process liveness, stateless edit sessions and MCP edit tools (`edits/`), and headless ACP client/permissions (`acp/`) |
| `packages/shared` | Domain types, edit-list records and matching, `TODO` parsing, reading steps from a D2 plan (`plan.ts`), task ordering and diagnostic logging |
| `packages/cli` | Published npm CLI (`@xbghc/warden`): user-level config loader (`config.ts`), Myers unified diff formatter (`diff.ts`), delta launcher for `warden diff` on a terminal (`pager.ts`), argument parser (`args.ts`), detached/waited task and review commands that never prompt (`runner.ts`) and stdio JSON-RPC host (`rpc.ts`) |
| `packages/nvim` | Zero-dependency Neovim 0.10+ plugin (`warden.nvim`): Floating Cockpit (`cockpit.lua`), fullscreen native `:diffthis` review tabpage and inline comments (`diff.lua`), plans and terminal pictures (`plan.lua`, `picture.lua`), async JSON-RPC client (`rpc.lua`) and statusline component (`statusline.lua`) |
| `packages/vscode` | Workbench card view and plan picture (`webview/`), plans (`plans.ts`), sidebar provider, agent menu, review documents, inline diff comments and VS Code settings/conversation host (`acp/`) |
| `test` | Integration tests (`acp*.test.ts`, `edit-tools.test.ts`, `cli.test.ts`, `plan.test.ts`, `rpc.test.ts`), the ACP fixture agent (`fixtures/acp-agent.mjs`), the headless Neovim suite (`nvim/suite.lua`) and the packaged-host suite (`vscode/suite.cjs`) |

`pnpm typecheck` checks engine, shared, cli and tests, then the extension and webview. `pnpm test` runs vitest in
two projects. The unit project holds the colocated tests in `packages/shared/src`,
`packages/engine/src` and `packages/cli/src`. The integration project holds `test/*.test.ts`: the `test/acp*.test.ts`
and `test/cli.test.ts` files start the fixture agent as a real subprocess, and `test/edit-tools.test.ts` covers the edit
tools over ACP, the Messages API agent against a stubbed client and the edit session. Integration
files run one at a time on Windows and Intel macOS, where they compete for process startup and disk
access.

The task list and edit lists live in a data directory outside the user's folder:
`$XDG_DATA_HOME/warden/<id>/`, or `~/.local/share/warden/<id>/`. Its layout, validation and locking
are described in [State and security](internals.md#state). The packaged-host launcher sets
`XDG_DATA_HOME` and the store tests pass a directory, so tests never read a developer's own
records. Engine errors keep their lower_snake_case codes through the host.

CI (`.github/workflows/ci.yml`) has five jobs:

- `quality`: release metadata, lint, typecheck, build and packed CLI smoke checks (including the publishing `npm@12.2.1` version), on Linux with Node 22.
- `test`: `pnpm test` on Linux (Node 20, 22 and 24, x64; Node 22, arm64), macOS (arm64 and Intel)
  and Windows.
- `neovim`: runs `pnpm test:nvim` in headless Neovim (`test/nvim/suite.lua` over `warden rpc`) on
  Linux, macOS and Windows.
- `vscode`: packages the VSIX after `quality`, checks it and uploads it as an artifact.
- `extension-host`: runs `pnpm test:vscode` against that VSIX on Linux, Windows and macOS, in VS Code
  1.106.0 and stable.

Verification after each behavior change includes its relevant edge cases: empty or missing state,
interruption, early stopping, no-submission turns, stale requests, concurrent branch changes and
replaced resources. Add regression coverage for missing boundaries and reproduced defects; report
the checks run and any remaining gaps alongside the normal flow. Use real ACP subprocesses and the
packaged extension host when the behavior crosses those boundaries.

`scripts/edit-agent.ts` runs the Messages API agent from a terminal, without VS Code. It reads the
given folder, prints each submission and asks for `y` to accept, `r` to reject, or feedback to
revise:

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
- `test/agent-menu.test.ts` covers the Configure Agent rows of each state.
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

- the workbench resolves its strict-CSP webview with the **Open Config** setup card and the agent
  menu shows **Not Configured** until an agent is ready;
- **Open Config** creates `$XDG_CONFIG_HOME/warden/config.jsonc` and opens it directly in the
  editor, and saving `"agent": "anthropic"` or an `"acpAgents"` profile updates the workbench live;
- a connection that fails is announced once by a notification offering **Connect ACP**;
- the ACP connection after a profile is saved;
- immediate execution from the inline composer card (and **New Task**): trimmed title, `session/new`
  in the user's folder with the MCP edit tools, stateless `submit` closing the task's agent process
  immediately (leaving only the single workbench connection in the agent menu), and reaching a
  **Ready for Review** card;
- review card: **Ready for Review** pill, submission summary, changed-file list (`Edited` / `New`),
  view badge, native diff against a read-only snapshot, and unchanged files until acceptance;
- rejection and inline diff comments: commenting on either side of a review diff starts a stateless
  revision turn carrying file, line range, quoted code and the pre-loaded edit list, comments added
  while the agent is working queue on the running card (with cancellation before dispatch) and flush
  automatically on the next `submit` while open diff snapshots refresh live, and **Reject** discards
  a candidate's result directly with zero model calls;
- automatic conflict re-proposal and live diff refresh when a saved target file changes on disk:
  non-conflicting disk saves refresh open review diff snapshots in place without re-running the
  agent, while conflicting disk saves automatically start a stateless revision turn with
  `Edit #1 cannot be applied` so the agent repairs and resubmits without modifying user files;
- an unsaved editor on a target file blocks acceptance, shows a notice on the review card, and
  leaves the submission waiting;
- acceptance writes every file directly from disk with zero model calls and moves the task to the
  **Applied** tab;
- **Stop** during startup and during a running turn ends the task's process and renders a
  **Stopped** card;
- a turn that finishes without calling `submit` closes its process and renders a **No Submission**
  card displaying the agent's reply;
- ordering (`move-task` / **Alt+Up**), and deletion with a declined and a confirmed prompt, stopping
  a running agent and leaving the user's files unchanged;
- **Implement with Warden** on a `TODO` comment pre-fills the sidebar composer without starting
  immediately, while an identifier named `TODO` gets no lens and a stale lens creates nothing;
- a D2 plan: a button above each open step, the picture (or the notice that `d2` is missing), the
  cursor and the picture following each other, the refusal of an unsaved plan, a double click making
  one ordinary task, and a step's button going when the user marks it done, while the plan file
  stays as written;
- branch isolation: tasks record the checked-out branch, checkouts are noticed automatically,
  other-branch tasks move into the **Branches** tab without offering review decisions, and
  **Move here** (`move-task-to-branch`) moves a task to the checked-out branch;
- Multi-Run candidate slots: toggling Multi-Run on in the composer launches parallel candidate
  subprocesses inside one task card, isolates each candidate's diff snapshot, targeted **Reject**
  and individual **Stop**, and automatically terminates all sibling candidate subprocesses when any
  candidate is accepted;
- stateless CLI → VS Code live interop and window-reload persistence: detached CLI tasks appear
  live in the VS Code sidebar and apply from VS Code, persisted **Ready for Review** submissions
  survive reload, and interrupted turns reconcile as **Failed**.

## Release

Finished work that passed its checks is released without waiting for a request; see the
[Git workflow](../AGENTS.md#git-workflow). `packages/cli/package.json` (`@xbghc/warden`) and
`packages/vscode/package.json` (`xbghc.warden`) carry the same version; the repository root remains
private.

1. Change the version in `packages/cli/package.json`, `packages/vscode/package.json` and the
   installation example of `README.md`.
2. Run `pnpm check:release`, which validates that both manifests and any release tag match.
3. Commit `Release X.Y.Z`, tag `vX.Y.Z`, and push `main` and the tag.
4. Follow CI for that commit and both the npm and VS Code Marketplace publications to completion.

Only a `vX.Y.Z` tag publishes `@xbghc/warden` and `xbghc.warden`. The tag starts
`.github/workflows/publish.yml`, which runs the whole CI workflow and then publishes `@xbghc/warden`
to npm via OIDC trusted publishing (`--provenance`, no `NPM_TOKEN`) in parallel with publishing the
CI-tested VSIX through the `vscode-marketplace` Entra federated identity. A manual run of the
workflow only checks that Marketplace authentication works. Never publish from a local machine.
