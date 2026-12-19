# Warden Big Edit

Reviewed edits across many files. You describe a task, an agent proposes a numbered list of edits
against your files, and nothing is written until you accept them. The agent reads and proposes;
it does not write files, run tests or run commands. Warden is meant to work with small, fast models.

Warden requires VS Code 1.106 or newer and Workspace Trust. It runs in desktop VS Code, Remote SSH,
WSL and Dev Containers. There is no server or CLI to start, and Warden runs no Git command.

## Get started

1. Install **Warden Big Edit** (`xbghc.warden`) and open a trusted folder.
2. Choose how tasks reach a model in the `warden.agent` setting:
   - `acp` (default): use **Configure ACP** in the Warden sidebar to add your ACP agent's
     command to `warden.acpAgents`. Warden connects at startup, offers the agent its edit tools over MCP and declines the
     agent's own write and command requests. Use the agent's read-only or ask-first mode.
   - `anthropic`: Warden calls the Anthropic Messages API with your own credentials and gives the
     model only read tools and the edit tools. `warden.anthropicModel` chooses the model.

**Warden: Configure ACP** holds authentication, reconnect controls and agent processes; a failed
connection is announced by a notification. For a custom agent, open **Custom Agent Example** there
for a bundled, commented JSON template. See the
[configuration examples](https://github.com/xbghc/warden/blob/main/docs/vscode.md#custom-agent-examples).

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

A `TODO` or `FIXME` comment carries **Implement with Warden**, which starts a task from it.

Testing and committing accepted edits stay with you.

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
