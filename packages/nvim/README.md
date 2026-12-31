# warden.nvim

Neovim 0.10+ frontend for Warden, built around **Option B: Zero-Sidebar Floating Cockpit + On-Demand Fullscreen Native Diff**.

- **Zero mandatory Lua dependencies** — pure Neovim Lua (`vim.system`, floating windows, `:diffthis`, `extmark` virtual comment threads, `vim.ui.select`).
- **Zero-sidebar idle footprint** — keeps 100% of your editor width for code, surfacing background activity through `require("warden").statusline()` / `lualine_component()`.
- **Shared stateless runtime & state** — connects to `@xbghc/warden` over stdio JSON-RPC (`warden rpc`), sharing `~/.config/warden/config.jsonc` / `config.json` (and global VS Code User settings fallback) plus the folder's saved tasks, live runs, persisted **Ready for Review** submissions and Multi-Run (`multiRunAgents`) configuration with the `warden` CLI and VS Code extension.

## Install

1. Install the Warden CLI (`>= 1.9.0`) so `warden` is on your `PATH`:

```sh
npm install -g @xbghc/warden
```

2. Add `xbghc/warden` in `lazy.nvim`:

```lua
{
  "xbghc/warden",
  config = function(plugin)
    vim.opt.rtp:append(plugin.dir .. "/packages/nvim")
    require("warden").setup({
      -- Optional statusline / keymap customization:
      -- keymaps = { cockpit = "<leader>ww", new_task = "<leader>wn", review = "<leader>wr", implement_todo = "<leader>wt" },
    })
  end,
}
```

Optional `lualine.nvim` component:

```lua
table.insert(opts.sections.lualine_x, require("warden").lualine_component())
```

## Workflow & Keymaps

| Key / Command | Action |
| --- | --- |
| `<leader>wn` / `:WardenNew` | Open centered mini prompt float (`<CR>` starts immediately, `<Up>` / `<Down>` switches between previous inputs, `<M-m>` toggles Multi-Run `N×`) |
| `<leader>wt` / `:WardenTodo` | Implement the `TODO` or `FIXME` comment on the cursor line |
| `<leader>wT` / `:WardenTodos` | Pick any workspace `TODO` / `FIXME` via `vim.ui.select` (Telescope / fzf-lua / Snacks compatible) |
| `<leader>wp` / `:WardenPlan [file]` | Open a `.d2` [plan](../../docs/workflow.md#plans) beside its picture; there `<leader>wt` starts a task for the step under the cursor |
| `<leader>ww` / `:Warden` | Toggle the centered dual-pane **Floating Cockpit** (tasks & Multi-Run candidates on the left, live unified diff preview on the right) |
| `a` / `r` / `<Tab>` (in Cockpit) | Accept selected candidate, reject/discard selected result, or cycle Multi-Run candidate tabs without leaving the float |
| `<CR>` (in Cockpit) / `:WardenReview` | Open **Fullscreen Native Dual-Pane `:diffthis` Tabpage** (changed-files panel, working tree on the left, read-only proposed snapshot with full Treesitter highlighting on the right); from a shell, `nvim +WardenReview` |
| `gc` / `gC` (in Review Diff) | Leave an inline comment on the cursor line or Visual line range (dispatches immediately, or queues with an extmark badge while the agent is revising); `gC` cancels a queued comment |
| `<Tab>` `<S-Tab>` / `]a` `[a` / `ga` / `gr` / `q` | Switch files, switch Multi-Run candidates live, accept, reject, or close the review tabpage |
| `<leader>e` / `<leader>b` / `i` (in Review Diff) | Focus the file panel, show or hide it, or switch it between tree and list (`diffview.nvim` keys; no Git repository needed) |

## License

MIT
