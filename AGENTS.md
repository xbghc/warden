# AGENTS.md

## Core contracts

- Warden keeps the user in control of what an agent changes. An agent reads the user's folder and proposes; each task's proposal stays in its own edit list; nothing reaches a file until the user accepts it. Because no agent writes, several tasks can be in progress in one folder at once, with no worktree or copy. Warden is not an autonomous coding agent: evaluate a feature against one loop of task, proposed edits, review, accept or reject.
- The agent proposes and the user applies. Agents read the user's folder as it is and never write files, run tests or run commands. The user's files change only when the user accepts a submission.
- A task is a title, the channel it was created on, the branch that was checked out then and a status. Creating a task or clicking **Implement with Warden** on a `TODO` or `FIXME` comment allocates nothing — no directory, clone, worktree or branch — and immediately starts one agent run for that task. There is no chat panel: while a task is running it offers **Stop Task**; if a run stops, fails or finishes without calling `submit`, the task cannot be resumed and must be deleted and recreated.
- A task continues only on its branch: the sidebar lists the checked-out branch's tasks at the top level in the user's order and groups the others by branch, where they take no decision until the user checks out that branch or moves the task to the current one. A task of no branch (no repository, a detached HEAD) continues anywhere.
- An edit list holds numbered edits (path, original text, new text) and new files, all written against the user's files, never against each other. An added edit must match exactly once and must not overlap another; errors name the edit concerned. Deleting files is out of scope.
- The agent has four edit tools: `add_edit`, `add_file`, `remove_edit` and `submit`. `submit` stays pending until the user decides. Reject returns the user's comment to the running turn and keeps the list. Accept matches every edit again in the current files and writes all or nothing; a failed match is reported as `Edit #N cannot be applied` so the running turn can repair it. There is no three-way merge and there are no conflict markers.
- A decision covers a whole submission, while records are stored individually. An accepted submission finishes the task and closes its agent session.
- Review uses native VS Code diffs of the current file against a read-only snapshot of the proposed content. Warden runs no Git command and never commits; it learns the checked-out branch by reading the repository's `HEAD` file.
- Two channels reach a model and share the edit list: ACP agents receive the edit tools as an MCP server and have their own write and command requests declined; the Anthropic Messages API channel gives the model only Warden's tools. Only the second guarantees that the model cannot write: Warden cannot stop an ACP agent that writes without asking. Neither channel is a product requirement in itself. See docs/agent.md.
- On the ACP channel Warden connects to the configured agent at startup in a trusted workspace and reconnects after User or Remote User profile changes. Initialization sends no work prompt and creates no task. Task runs keep separate connections with the user's folder as process and session cwd, apply any session options (`model`, `mode`, `thoughtLevel`, `configOptions`) configured in `warden.acpAgents`, answer permission requests deterministically from `warden.acpAllowedTools` (or per-profile `allowedTools`) with no interactive prompt, and close their process when the run ends. Reopening Warden resumes no work. Warden ends the processes it started.
- Workbench access requires an available agent. Once loading has finished, an unavailable ACP agent shows only the native Configure ACP button. The sidebar is the task list alone and shows no connection state: profile settings, tool approvals, authentication, reconnect controls, agent processes and the channel live in the Configure ACP picker, and a failed connection is announced once by a notification.
- Warden holds no code, preset or default for a particular ACP agent. It branches on protocol fields and negotiated capabilities, never on an agent's name or the text of its errors, and it writes no profile: `warden.acpAgents` is the user's. Fitting an agent to Warden is done in that profile or in the agent, from the contract in docs/agent.md.
- Executable commands, the channel, session options and tool approvals come only from User or Remote User settings.

## Read by task

Read the relevant contract before editing. Workflow takes precedence over the current implementation.

| Task | Source of truth |
| --- | --- |
| Naming, interface copy and domain vocabulary | [Terminology](docs/terminology.md) |
| Product scope and the task loop | [Workflow](docs/workflow.md) |
| Edit lists, tools, matching and applying | [Edit lists](docs/edits.md) |
| Native views, review commands and settings | [VS Code](docs/vscode.md) |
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
| `pnpm package:vscode` / `pnpm check:vscode` / `pnpm test:vscode` | Package VSIX / check assets / run the task loop in a real extension host against the packaged VSIX |

## Conventions

- Use the canonical terms in [Terminology](docs/terminology.md). Commit, diff and rebase keep their Git meanings and are the user's actions. Preserve existing protocol and storage identifiers unless a migration is explicitly part of the task.
- Code, comments, commit messages, docs and Warden-owned UI strings use English. Preserve the language of user content and agent-provided text.
- `packages/shared` is raw TypeScript shared by engine and extension. Use `import type`; relative imports include `.js`.
- Preserve lower_snake_case error codes through the host.
- Comments explain why and sit above the relevant branch. Update the topic doc for behavior changes; keep README short and update it when the task loop changes. Repair links when renaming headings.
- Use native VS Code pickers, editors, diffs, settings and output. The Workbench sidebar (`warden.task`) is a lightweight, framework-free webview (`packages/vscode/src/webview/`) styled solely with VS Code's `--vscode-*` theme tokens for dark, light and high-contrast themes.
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
