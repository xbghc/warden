# Warden

A VS Code workbench for small, reviewed changes. You describe a task, an agent proposes edits
against your files, and nothing is written until you accept them. The agent reads and proposes;
it does not write files, run tests or run commands. Warden is meant to work with small, fast models.

## Install

Install **Warden Big Edit** (`xbghc.warden`) in VS Code 1.106 or newer and open a trusted folder. It runs in
desktop VS Code, Remote SSH, WSL and Dev Containers. There is no server or CLI to start.

Choose how tasks reach a model in the `warden.agent` setting:

- `acp` (default): configure an ACP agent through **Warden: Configure ACP**. Warden connects at
  startup, offers the agent its edit tools over MCP and declines the agent's own write and command
  requests. Use the agent's read-only or ask-first mode. See
  [custom agent examples](docs/vscode.md#custom-agent-examples).
- `anthropic`: Warden calls the Anthropic Messages API with your own credentials and gives the
  model only read tools and the edit tools. `warden.anthropicModel` chooses the model.

To build a local VSIX:

```sh
pnpm install
pnpm package:vscode
code --install-extension packages/vscode/warden-1.0.4.vsix
```

## The loop

1. **Add a task.** Enter a title. Nothing is copied or branched; the task belongs to the branch
   you have checked out, and tasks of other branches are grouped below.
2. **Chat.** Open Task Chat and describe the change. The agent reads your folder as it is and
   builds a numbered edit list; each edit is written against your file.
3. **Review.** When the agent submits, the task shows **Review** and expands into the files it
   would change. Each opens as a native diff of your current file against the proposed content.
4. **Decide.** **Reject Edits…** returns your comment to the agent, which keeps working.
   **Accept Edits** matches every edit again in your current files and writes all of them, or none
   if one no longer matches. An accepted task is finished.

Warden runs no Git command. Testing and committing accepted edits stay with you.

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
| [Working with agents](docs/agent.md) | Channels, what an ACP agent must support, permissions |
| [ACP design](docs/acp-design.md) | Protocol ownership, sessions and recovery |
| [Terminology](docs/terminology.md) | Canonical names |
| [State and security](docs/internals.md) | Saved state, locks and what can reach your files |
| [Platform](docs/environment.md) | Local and remote hosts |
| [Development](docs/development.md) | Build, test and release |

## License

MIT
