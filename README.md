# Warden

Warden keeps you in control of what an agent changes. You create a task or click **Implement with
Warden** on a `TODO` comment, an agent immediately reads your folder and proposes edits, and
nothing is written until you accept them. Each task keeps its proposal in its own edit list, so
several tasks can run in one folder at once, without worktrees or copies. The agent does not write
files, run tests or run commands.

## Install

Install **Warden Big Edit** (`xbghc.warden`) in VS Code 1.106 or newer and open a trusted folder.
It runs in desktop VS Code, Remote SSH, WSL and Dev Containers.

Choose how tasks reach a model in the `warden.agent` setting:

- `acp` (default): add your ACP agent's command (and optional `model`, `mode`, `thoughtLevel`,
  `configOptions` or `allowedTools`) to `warden.acpAgents`; **Warden: Configure ACP** opens a menu
  that leads to the setting and a commented example. Warden connects at startup, gives the agent
  its edit tools over MCP, approves tools matched by `warden.acpAllowedTools` (`["*"]` by default)
  and declines write and command requests without interactive prompts. It cannot stop an agent that
  writes without asking, so use the agent's read-only or ask-first mode. See
  [Configuring an ACP agent](docs/agent.md#configuring-an-acp-agent).
- `anthropic`: Warden calls the Anthropic Messages API with your own credentials. The model has
  only Warden's read tools and edit tools, so it cannot write. `warden.anthropicModel` chooses the
  model.

To build a local VSIX:

```sh
pnpm install
pnpm package:vscode
code --install-extension packages/vscode/warden-1.3.0.vsix
```

## The loop

1. **Start a task.** Run **New Task** and describe what should change, or click **Implement with
   Warden** on a `TODO` or `FIXME` comment. Nothing is copied or branched, and the agent starts
   immediately. Use **Stop Task** on the row to stop a running task; if a run finishes without
   calling `submit`, delete the task and create a clearer one.
2. **Review.** When the agent submits, the task shows **Review** and expands into the files it
   would change. Each opens as a native diff of your current file against the proposed content.
3. **Decide.** **Reject Edits…** sends your comment back to the running agent, which updates the
   list and submits again. **Accept Edits** matches every edit again in your files as they are now
   and writes all of them, or none if one no longer matches. An accepted task is finished.

## Keyboard

Use the Command Palette for `Warden` actions. In a proposed-content snapshot, **Ctrl+Alt+C**
(**Cmd+Alt+C** on macOS) copies the file location or selected line range. With the task list
focused, **Alt+Up** and **Alt+Down** reorder tasks.

## Documentation

| Guide | Contents |
| --- | --- |
| [Workflow](docs/workflow.md) | Responsibilities, the task loop and its boundaries |
| [Edit lists](docs/edits.md) | Edits, the four agent tools, matching and applying |
| [VS Code](docs/vscode.md) | Workbench, review, settings and agent configuration |
| [Working with agents](docs/agent.md) | Channels, configuring an ACP agent, permissions |
| [ACP design](docs/acp-design.md) | Protocol ownership, sessions and permissions |
| [Terminology](docs/terminology.md) | Canonical names |
| [State and security](docs/internals.md) | Saved state, locks and what can reach your files |
| [Development](docs/development.md) | Build, test and release |

## License

MIT
