# Warden

Warden keeps you in control of what an agent changes. You create a task or click **Implement with
Warden** on a `TODO` comment, an agent immediately reads your folder and proposes edits, and
nothing is written until you accept them. Each task keeps its proposal in its own edit list, so
several tasks can run in one folder at once, without worktrees or copies. The agent does not write
files, run tests or run commands.

## Install

### VS Code extension

Install **Warden Big Edit** (`xbghc.warden`) in VS Code 1.106 or newer and open a trusted folder.
It runs in desktop VS Code, Remote SSH, WSL and Dev Containers.

### Command-line interface

```sh
npm install -g @xbghc/warden
warden "Extract duplicate retry logic into a helper"
```

The CLI (`@xbghc/warden`) runs on Node.js 20+ without prompting (only `warden diff` on a terminal
opens a pager, when [delta](https://github.com/dandavison/delta) is installed), reads
`~/.config/warden/config.jsonc` or `config.json` (falling back to `warden.*` entries in your global
VS Code User `settings.json`), launches tasks in the background by default (`--wait` to wait for
submission), and shares live running tasks, persisted **Ready for Review** submissions and edit
lists with the VS Code extension and Neovim plugin.

### Neovim plugin (`warden.nvim`)

Requires Neovim 0.10+ and `@xbghc/warden` on `PATH` (`npm install -g @xbghc/warden`). Add
`xbghc/warden` in `lazy.nvim`:

```lua
{
  "xbghc/warden",
  config = function(plugin)
    vim.opt.rtp:append(plugin.dir .. "/packages/nvim")
    require("warden").setup({})
  end,
}
```

Use `<leader>wn` (`:WardenNew`) to launch a task from a centered mini prompt, `<leader>ww`
(`:Warden`) to open the zero-sidebar **Floating Cockpit** with live unified diffs and Multi-Run
candidate switching, and `<CR>` (`:WardenReview`) to open a fullscreen native dual-pane `:diffthis`
review tabpage with inline `gc` comments. See [Neovim](docs/nvim.md).

Choose how tasks reach a model in `~/.config/warden/config.jsonc` (**Open Config** in the Warden
sidebar or **Warden: Open Config**, shared across VS Code, the CLI and Neovim; User `settings.json`
remains supported as a fallback):

- `acp` (default): add your ACP agent's command (and optional `model`, `mode`, `thoughtLevel`,
  `configOptions` or `allowedTools`) under `"acpAgents"`. Warden connects at startup and on save,
  gives the agent its edit tools over MCP, approves tools matched by `"acpAllowedTools"` (`["*"]`
  by default) and declines write and command requests without interactive prompts. It cannot stop
  an agent that writes without asking, so use the agent's read-only or ask-first mode. See
  [Configuring an ACP agent](docs/agent.md#configuring-an-acp-agent).
- `api`: set `"agent": "api"` (with `"modelProvider"` and `"model"`) to call a configured API
  provider directly (`"anthropic"` and `"openai"` exist out of the box, and `"modelProviders"` defines
  any number of custom Anthropic Messages, OpenAI Chat Completions or OpenAI Responses endpoints
  with `"envKey"` or `"apiKey"`). The model has only Warden's read tools and edit tools, so it
  cannot write, and `multiRunAgents` can mix multiple providers, models and ACP agents in parallel.

To build a local VSIX:

```sh
pnpm install
pnpm package:vscode
code --install-extension packages/vscode/warden-1.21.0.vsix
```

## The loop

1. **Start a task.** Enter what should change in the sidebar composer (or click **Implement with
   Warden** on a `TODO` or `FIXME` comment to pre-fill the composer), toggle **Multi-Run (`N×`)** if
   desired (or pass `-M` / `--multi` in the CLI), and press **Enter**. Nothing is copied or
   branched, and the agent starts immediately in its own card — or launches all candidate slots
   configured in `warden.multiRunAgents` in parallel for the same task, using different ACP
   profiles, Anthropic models or per-slot instructions without worktrees. Use **Stop** on the card
   to stop a running task or candidate; if a run finishes without calling `submit`, delete the card
   and create a clearer task.
2. **Review.** When an agent calls `submit`, the submission is persisted statelessly on disk and
   its agent process closes immediately. The task card shows **Ready for Review** across VS Code,
   Neovim and `warden diff` / `warden list` (even across window reloads or CLI → VS Code hand-off)
   alongside the summary and changed files. Selecting a file opens a native diff of your current
   file against that candidate's proposed content.
3. **Decide.** Leave inline comments directly in the diff editor (`+` in the gutter, or
   `warden comment` in the CLI) to start a stateless revision turn seeded with the candidate's
   saved edit list; comments added while the agent is already working queue on disk and flush
   automatically when that turn submits. If a saved file on the checked-out branch changes and
   conflicts with a waiting submission, Warden automatically launches a revision turn with the
   unmatched-edit notices (while non-conflicting saves refresh open review diffs in place). Click
   **Reject** on the card (`warden reject`) to discard a result with zero model calls. **Accept**
   (`warden accept`) matches every edit again in your files as they are now and writes all of them
   directly from disk with zero model calls, or starts a repair revision if one no longer matches.
   Accepting any candidate automatically stops all sibling candidate runs and moves the task to the
   **Applied** tab.

## Plans

For work that takes several tasks, write a [D2](https://d2lang.com) file whose boxes are steps and
whose arrows are their order. Open it with **Warden: Open Plan** in VS Code, `:WardenPlan` in Neovim
or `warden plan <file.d2>`, and start a task for the step you pick. Mark a step `class: done` when
you consider it finished. The file is yours alone; neither Warden nor an agent writes to it. See
[Plans](docs/workflow.md#plans).

## Keyboard

Use the Command Palette for `Warden` actions. In the sidebar composer, **Enter** starts a task,
**Shift+Enter** adds a line, and **Up** / **Down** switches between previous task inputs. In a
proposed-content snapshot, **Ctrl+Alt+C** (**Cmd+Alt+C** on macOS) copies the file location or
selected line range. With a task card focused, **Alt+Up** and **Alt+Down** reorder tasks.

## Documentation

| Guide | Contents |
| --- | --- |
| [Workflow](docs/workflow.md) | Responsibilities, the task loop, plans and boundaries |
| [Edit lists](docs/edits.md) | Edits, the agent tools, matching and applying |
| [VS Code](docs/vscode.md) | Workbench, review, settings and agent configuration |
| [Neovim](docs/nvim.md) | Floating Cockpit, native `:diffthis` review tabpage, commands and keymaps |
| [Working with agents](docs/agent.md) | Channels, configuring an ACP agent, permissions |
| [ACP design](docs/acp-design.md) | Protocol ownership, sessions and permissions |
| [Terminology](docs/terminology.md) | Canonical names |
| [State and security](docs/internals.md) | Saved state, locks and what can reach your files |
| [Development](docs/development.md) | Build, test and release |

## License

MIT
