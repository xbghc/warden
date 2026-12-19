# Warden Big Edit

Warden keeps you in control of what an agent changes. You describe a task, an agent reads your
folder and proposes a numbered list of edits, and nothing is written until you accept them. Each
task keeps its proposal in its own edit list, so several tasks can be in progress in one folder at
once, without worktrees or copies. The agent does not write files, run tests or run commands.

Warden requires VS Code 1.106 or newer and Workspace Trust. It runs in desktop VS Code, Remote SSH,
WSL and Dev Containers. There is no server or CLI to start, and Warden runs no Git command.

## Get started

1. Install **Warden Big Edit** (`xbghc.warden`) and open a trusted folder.
2. Choose how tasks reach a model in the `warden.agent` setting:
   - `acp` (default): add your ACP agent's command to `warden.acpAgents`. **Configure ACP** in
     the Warden sidebar opens a menu that leads to the setting and a commented example. Warden
     connects at startup, gives the agent its edit tools over MCP and declines the agent's own requests to write or run
     commands. It cannot stop an agent that writes without asking, so use the agent's read-only or
     ask-first mode.
   - `anthropic`: Warden calls the Anthropic Messages API with your own credentials. The model
     has only Warden's read tools and edit tools, so it cannot write. `warden.anthropicModel`
     chooses the model.

**Warden: Configure ACP** also holds authentication, reconnecting and the agent processes Warden
started. A failed connection is announced once by a notification. What Warden expects of an agent
is in [Configuring an ACP agent](https://github.com/xbghc/warden/blob/main/docs/agent.md#configuring-an-acp-agent).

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

A `TODO` or `FIXME` comment carries **Implement with Warden**, which starts a task from it.

Testing and committing what you accepted stay with you.

## Guides

- [VS Code guide](https://github.com/xbghc/warden/blob/main/docs/vscode.md): workbench, review,
  Task Chat, settings and agent configuration.
- [Edit lists](https://github.com/xbghc/warden/blob/main/docs/edits.md): edits, the four agent
  tools, matching and applying.
- [Working with agents](https://github.com/xbghc/warden/blob/main/docs/agent.md): channels,
  configuring an ACP agent and permissions.
- [Workflow](https://github.com/xbghc/warden/blob/main/docs/workflow.md): responsibilities, the
  task loop and its boundaries.
- [Development](https://github.com/xbghc/warden/blob/main/docs/development.md): build a local
  VSIX, debug the extension and run verification.

## License

MIT
