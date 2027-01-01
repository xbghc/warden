# Warden Big Edit

Warden keeps you in control of what an agent changes. You describe a task or click **Implement with
Warden** on a `TODO` comment, an agent immediately reads your folder and proposes a numbered list
of edits, and nothing is written until you accept them. Each task keeps its proposal in its own
edit list, so several tasks can run in one folder at once, without worktrees or copies. The agent
does not write files, run tests or run commands.

Warden requires VS Code 1.106 or newer and Workspace Trust. It runs in desktop VS Code, Remote SSH,
WSL and Dev Containers.

## Get started

1. Install **Warden Big Edit** (`xbghc.warden`) and open a trusted folder.
2. Click **Open Config** in the Warden sidebar (or run **Warden: Open Config**) to open
   `~/.config/warden/config.jsonc` directly in the editor (shared with the `warden` CLI and Neovim;
   VS Code User `settings.json` also remains supported as a fallback):
   - `acp` (default): add your ACP agent's command (and optional `model`, `mode`, `thoughtLevel`,
     `configOptions` or `allowedTools`) under `"acpAgents"` and save. Warden connects
     automatically, gives the agent its edit tools over MCP, approves configured read/search tools
     automatically and declines write and command requests. It cannot stop an agent that writes
     without asking, so use the agent's read-only or ask-first mode.
   - `api`: set `"agent": "api"` (with `"modelProvider"` and `"model"`) and save. Built-in
     `"anthropic"` and `"openai"` exist out of the box, and `"modelProviders"` lets you add custom
     `anthropic`, `openai-chat` or `openai-responses` endpoints with `"envKey"` or `"apiKey"`. The
     model has only Warden's read tools and edit tools, so it cannot write, and `"multiRunAgents"`
     can run different providers, models and ACP agents in parallel.

**Warden: Configure Agent** holds authentication, reconnecting, **Open Config** and the agent
processes Warden started. A failed connection or invalid configuration is announced once by a
notification. What Warden expects of an agent is in
[Configuring an ACP agent](https://github.com/xbghc/warden/blob/main/docs/agent.md#configuring-an-acp-agent).

## The loop

1. **Start a task.** Enter what should change in the sidebar composer (or click **Implement with
   Warden** on a `TODO` or `FIXME` comment to pre-fill the composer) and press **Enter**. Nothing is
   copied or branched, and the agent begins working immediately in its own card. Toggle the
   **Multi-Run (`N×`)** button in the composer to run all candidate entries configured in
   `warden.multiRunAgents` in parallel inside a single task card. Use **Stop** on a running card to
   stop it; if a run finishes without calling `submit`, delete the card and create a clearer task.
2. **Review.** When an agent calls `submit` (whether started in VS Code, the `warden` CLI or
   Neovim), the submission is persisted statelessly on disk, its agent process closes, and the card
   shows **Ready for Review** (with candidate tabs when Multi-Run is enabled) alongside the summary
   and changed files. Selecting a file opens a native diff of your current file against that
   candidate's proposed content.
3. **Decide.** Leave inline comments directly on lines in the diff editor (`+` in the gutter) to
   launch a stateless revision turn; comments added while the agent is working queue and flush
   automatically when it submits. If a saved file on the checked-out branch changes and conflicts
   with a waiting submission, Warden automatically launches a revision turn with the unmatched-edit
   notices while refreshing open diffs in place on non-conflicting saves. Click **Reject** on the
   card to discard a result with zero model calls. **Accept** matches every edit again in your
   files as they are now and writes all of them directly from disk with zero model calls, or asks
   the agent to repair them if one no longer matches. Accepting any candidate automatically stops
   all sibling runs and moves the task to the **Applied** tab.

## Plans

For work that takes several tasks, write a [D2](https://d2lang.com) file whose boxes are steps and
whose arrows are their order, and run **Warden: Open Plan**. The picture appears beside the source,
and **Start** above a step starts a task for it. Give a step `class: done` when you consider it
finished, and it turns green. Warden and the agent never change the file. The picture needs `d2` on
`PATH`. See [Plans](https://github.com/xbghc/warden/blob/main/docs/workflow.md#plans).

## Guides

- [VS Code guide](https://github.com/xbghc/warden/blob/main/docs/vscode.md): workbench, review,
  settings and agent configuration.
- [Edit lists](https://github.com/xbghc/warden/blob/main/docs/edits.md): edits, the agent tools,
  matching and applying.
- [Working with agents](https://github.com/xbghc/warden/blob/main/docs/agent.md): channels,
  configuring an ACP agent and permissions.
- [Workflow](https://github.com/xbghc/warden/blob/main/docs/workflow.md): responsibilities, the
  task loop and its boundaries.
- [Development](https://github.com/xbghc/warden/blob/main/docs/development.md): build a local
  VSIX, debug the extension and run verification.

## License

MIT
