# Warden

Warden keeps you in control of what an agent changes. You describe a task, an agent reads your
folder and proposes edits, and nothing is written until you accept them. Each task keeps its
proposal in its own edit list, so several tasks can be in progress in one folder at once, without
worktrees or copies. The agent does not write files, run tests or run commands.

## Install

Install **Warden Big Edit** (`xbghc.warden`) in VS Code 1.106 or newer and open a trusted folder. It runs in
desktop VS Code, Remote SSH, WSL and Dev Containers. There is no server or CLI to start.

Choose how tasks reach a model in the `warden.agent` setting:

- `acp` (default): add your ACP agent's command to `warden.acpAgents`; **Warden: Configure ACP**
  opens a menu that leads to the setting and a commented example. Warden connects at startup, gives
  the agent its edit tools over MCP and declines the agent's own requests to write or run commands. It cannot stop an
  agent that writes without asking, so use the agent's read-only or ask-first mode. See
  [Configuring an ACP agent](docs/agent.md#configuring-an-acp-agent).
- `anthropic`: Warden calls the Anthropic Messages API with your own credentials. The model has
  only Warden's read tools and edit tools, so it cannot write. `warden.anthropicModel` chooses the
  model.

To build a local VSIX:

```sh
pnpm install
pnpm package:vscode
code --install-extension packages/vscode/warden-1.1.2.vsix
```

## The loop

1. **Add a task.** Enter a title. Nothing is copied or branched. The task belongs to the branch
   you have checked out; tasks of other branches are grouped below it.
2. **Chat.** Open Task Chat and describe the change. The agent reads your folder as it is and
   builds a numbered edit list. Every edit is written against your file, not against another edit.
3. **Review.** When the agent submits, the task shows **Review** and expands into the files it
   would change. Each opens as a native diff of your current file against the proposed content.
4. **Decide.** **Reject Edits…** sends your comment back to the agent, which keeps working.
   **Accept Edits** matches every edit again in your files as they are now and writes all of them,
   or none if one no longer matches. An accepted task is finished.

Warden runs no Git command. Testing and committing what you accepted stay with you.

## Keyboard

Use the Command Palette for `Warden` actions. In a proposed-content snapshot, **Ctrl+Alt+C**
(**Cmd+Alt+C** on macOS) copies the file location or selected line range. With the task list
focused, **Alt+Up** and **Alt+Down** reorder tasks.

## Documentation

| Guide | Contents |
| --- | --- |
| [Workflow](docs/workflow.md) | Responsibilities, the task loop and its boundaries |
| [Edit lists](docs/edits.md) | Edits, the four agent tools, matching and applying |
| [VS Code](docs/vscode.md) | Workbench, review, Task Chat, settings and agent configuration |
| [Working with agents](docs/agent.md) | Channels, configuring an ACP agent, permissions |
| [ACP design](docs/acp-design.md) | Protocol ownership, sessions and recovery |
| [Terminology](docs/terminology.md) | Canonical names |
| [State and security](docs/internals.md) | Saved state, locks and what can reach your files |
| [Platform](docs/environment.md) | Local and remote hosts |
| [Development](docs/development.md) | Build, test and release |

## License

MIT
