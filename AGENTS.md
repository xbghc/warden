# AGENTS.md

## Core contracts

- Warden keeps the user in control of what an agent changes. An agent reads the user's folder and proposes; each proposal stays in its own edit list; nothing reaches a file until the user accepts it. Because no agent writes, several tasks can be in progress in one folder at once, with no worktree or copy. Warden is not an autonomous coding agent: evaluate a feature against one loop of task, proposed edits, review, then comment, accept or reject. Multi-Run runs inside that loop; it adds neither a chat nor another way to write.
- The agent proposes and the user applies. Agents read the user's folder as it is and never write files, run tests or run commands. The user's files change only when the user accepts a submission.
- The loop runs in the headless engine (`packages/engine`). The VS Code extension, the `warden` CLI (`@xbghc/warden`) and the Neovim plugin (`warden.nvim`, which talks to `warden rpc`) are front ends over it and share a folder's saved task list, run and submission records and edit lists. Any front end can inspect, comment on, accept, reject or stop a task started by another front end. A contract below holds in every front end unless it names one.
- A task is a title, the channel it was created on, the branch that was checked out then and a status. Creating a task allocates nothing — no directory, clone, worktree or branch — and immediately starts its agent run; the agent names the task with `set_title`. In VS Code, clicking **Implement with Warden** on a `TODO` or `FIXME` comment pre-fills the composer and starts nothing until the user sends it; `:WardenTodo` and `warden todo` start at once. There is no chat panel and no follow-up turn: a running task offers **Stop**; if a run stops, fails or finishes without calling `submit`, the task cannot be resumed and must be deleted and recreated.
- With Multi-Run on (the `N×` toggle, `--multi`), one task starts every candidate slot of `warden.multiRunAgents` in parallel, at most eight. Each candidate has its own agent session and edit list and reads the same files; a decision is on one candidate. Accepting one applies it, stops the others and removes their edit lists.
- A task continues only on its branch: **Active**, **Review** and **Applied** list the checked-out branch's tasks in the user's order, and **Branches** groups the others by branch, where they take no decision until the user checks out that branch or moves the task to the current one. A task of no branch (no repository, a detached HEAD) continues anywhere.
- A plan is a D2 file that the user writes alone. Neither Warden nor an agent writes to it, and edits to it are refused in the tasks started from it, revisions included. A shape with a box is a step, words without one are a note that goes to the agent with the steps it concerns, an arrow is an order that Warden shows and never enforces, and the class `done`, which only the user gives, is a step's one state. Warden's only action on a plan is to start an ordinary task for the step the user picks; it keeps no link from the task to the step and marks nothing when the task is accepted. The plan has no agent tool, no sidebar view and no automatic start. Its picture comes from the user's own `d2`; everything else about a plan works without it.
- An edit list holds numbered edits (path, original text, new text) and new files, all written against the user's files, never against each other. An added edit must match exactly once and must not overlap another; errors name the edit concerned. Paths stay inside the user's folder. Deleting files is out of scope.
- Warden gives the agent five tools: `set_title` and the four edit tools `add_edit`, `add_file`, `remove_edit` and `submit`. `submit` is stateless: it persists the submission summary and review state on disk and completes the agent's proposal turn immediately, closing its agent process. Waiting submissions survive window reloads and are shared across the CLI, VS Code and Neovim. The user decides in one of three ways. A comment — an inline diff comment in VS Code and Neovim, or `warden comment` in the CLI — keeps the persisted edit list and starts a stateless revision turn carrying the original prompt, previous summary, pre-loaded edit list and feedback; a comment written while the agent is already revising queues on disk and starts a revision turn as soon as that turn submits. Reject discards the result with zero model calls: it removes that candidate's edit list, and removes the task when no other candidate is running or waiting. Accept matches every edit again in the current files and writes all or nothing directly from the persisted edit list with zero model calls; a failed match (`Edit #N cannot be applied`) writes nothing and starts a stateless revision turn so the agent repairs the edit list against the current files. There is no three-way merge and there are no conflict markers.
- While a submission waits on the checked-out branch, a saved change to one of its target files is checked at once by open review front ends. If an edit no longer matches, Warden starts a stateless revision turn with the unmatched-edit notices without waiting for Accept; if every edit still matches, the open review refreshes in place. Unsaved editor buffers and branch checkouts trigger nothing.
- A decision covers one candidate's whole submission, while records are stored individually. An accepted submission finishes the task, stops any running sibling candidates and removes its run and edit artifacts.
- Review compares the current file with a read-only snapshot of the proposed content: native diff editors in VS Code, a `:diffthis` tabpage in Neovim, unified diffs in the CLI, which a terminal shows through `delta` when the user has it installed. Warden runs no Git command and never commits; it learns the checked-out branch by reading the repository's `HEAD` file.
- Two channels reach a model and share the edit list: ACP agents receive Warden's tools as an MCP server and have their own write and command requests declined; the direct API channel (`"agent": "api"`, supporting named `modelProviders` over `anthropic`, `openai-chat` and `openai-responses` wire APIs) gives the model only Warden's tools. Only the second guarantees that the model cannot write: Warden cannot stop an ACP agent that writes without asking. Neither channel is a product requirement in itself. See docs/agent.md.
- On the ACP channel the VS Code extension connects to the configured agent at startup in a trusted workspace and reconnects after user configuration changes. Initialization sends no work prompt and creates no task. Task turns keep separate connections with the user's folder as process and session cwd, apply any session options (`model`, `mode`, `thoughtLevel`, `configOptions`) configured in `acpAgents`, answer permission requests deterministically from `acpAllowedTools` (or per-profile `allowedTools`) with no interactive prompt, and close their process immediately when the proposal or revision turn ends. Reopening Warden resumes no interrupted turn, while persisted `Ready for Review` submissions remain available for review, comments, acceptance or rejection. Warden ends the processes it started.
- In VS Code, Workbench access requires an available agent. Once loading has finished, an unavailable agent shows only an **Open Config** setup card that opens `~/.config/warden/config.jsonc` directly in the editor (creating a commented template with no agent presets when absent). The sidebar shows no connection state: **Configure Agent** holds authentication, reconnect/disconnect controls, live agent processes, output and **Open Config**, and a failed connection or invalid configuration is announced once by a notification.
- Warden holds no code, preset or default for a particular ACP agent. It branches on protocol fields and negotiated capabilities, never on an agent's name or the text of its errors, and it writes no profile: `acpAgents` is the user's. Fitting an agent to Warden is done in that profile or in the agent, from the contract in docs/agent.md.
- Executable commands, the channel, session options, tool approvals and Multi-Run slots come only from user-level configuration: `~/.config/warden/config.jsonc` (or `config.json`, `$XDG_CONFIG_HOME/warden/`), shared across VS Code, the CLI and `warden rpc`, with fallback to global VS Code User / Remote User settings when no Warden config file exists. A folder's own files supply none of them.

## Read by task

Read the relevant contract before editing. Workflow takes precedence over the current implementation.

| Task | Source of truth |
| --- | --- |
| Naming, interface copy and domain vocabulary | [Terminology](docs/terminology.md) |
| Product scope, the task loop, plans and Multi-Run | [Workflow](docs/workflow.md) |
| Edit lists, tools, matching and applying | [Edit lists](docs/edits.md) |
| Workbench, review commands and settings | [VS Code](docs/vscode.md) |
| Neovim plugin, its keymaps and commands | [Neovim](docs/nvim.md) |
| CLI commands and configuration file | [CLI README](packages/cli/README.md) |
| Saved state, locks and what can reach the user's files | [State and security](docs/internals.md); document new reads and writes in its [security model](docs/internals.md#security-model) |
| Channels, ACP ownership, permissions and sessions | [Agent usage](docs/agent.md), [ACP design](docs/acp-design.md) |
| Build, verification and release | [Development](docs/development.md) |

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm typecheck` | TypeScript: engine/shared/cli/tests and extension |
| `pnpm test` | Unit tests and agent-process integration tests |
| `pnpm lint` | Biome; safe fixes: `pnpm exec biome check . --write` |
| `pnpm build` / `pnpm build:cli` / `pnpm build:vscode` | Check release metadata and build the CLI and extension |
| `pnpm check:cli` | Pack the npm CLI tarball and verify an isolated task loop outside `node_modules` |
| `pnpm test:nvim` | Build the CLI and run the headless Neovim suite over `warden rpc` |
| `pnpm package:vscode` / `pnpm check:vscode` / `pnpm test:vscode` | Package VSIX / check assets / run the task loop in a real extension host against the packaged VSIX |
| `pnpm check:release` | Check that both package versions and any release tag agree |

## Conventions

- Use the canonical terms in [Terminology](docs/terminology.md). Commit, diff and rebase keep their Git meanings and are the user's actions. Preserve existing protocol and storage identifiers unless a migration is explicitly part of the task.
- Code, comments, commit messages, docs and Warden-owned UI strings use English. Preserve the language of user content and agent-provided text.
- `packages/shared` is raw TypeScript shared by the engine, the CLI and the extension. Use `import type`; relative imports include `.js`.
- Preserve lower_snake_case error codes through the host.
- Comments explain why and sit above the relevant branch. Update the topic doc for behavior changes; keep the READMEs (root, `packages/vscode`, `packages/cli`, `packages/nvim`) short and update them when the task loop changes. Repair links when renaming headings.
- Use native VS Code pickers, editors, diffs, settings and output. The Workbench sidebar (`warden.task`) is a lightweight, framework-free webview (`packages/vscode/src/webview/`) styled solely with VS Code's `--vscode-*` theme tokens for dark, light and high-contrast themes.
- `packages/nvim` requires no other Lua plugin and reaches Warden only through `warden rpc`.
- Agent tests use the fixture agent in `test/fixtures/acp-agent.mjs` and a scripted Messages API server; no test calls a real model.

## Git workflow

- Commit directly to `main`. Titles use sentence-case imperative without a prefix; feature commits explain motivation and consequences in the body.
- Push finished work that passed its checks to `main` and release it, without waiting for approval. A UI or UX change the user did not ask for is the exception: describe it and wait. Never force-push or move a pushed tag.
- After every push, follow CI for the exact pushed commit until all required quality checks and Windows/Linux/macOS matrix jobs pass. Fix failures and repeat; report the validated commit and successful run link.
- Release by following [Release](docs/development.md#release) through CI-tested npm (`@xbghc/warden`) and VSIX (`xbghc.warden`) publication.

## Verification and report

- Verify native UI in the packaged extension host per [UI verification](docs/development.md#ui-verification). Report coverage.
- Run the relevant local checks before pushing, and report a concise summary of the change and its verification, so the user can check the released work quickly.
- Verification after development must cover relevant edge cases, including interrupted operations, invalid or replaced state, and files the user changed while a submission was waiting. Add regression tests for uncovered behavior and fixes, and report which boundaries were tested and any gaps.
