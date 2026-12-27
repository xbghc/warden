# Neovim

`warden.nvim` (`packages/nvim`) is Warden's native Neovim 0.10+ frontend. It implements the
**Floating Cockpit** workflow: zero permanent sidebars while you write code, a centered dual-pane
floating cockpit (`<leader>ww`) for quick unified-diff triage and Multi-Run candidate switching,
and an on-demand fullscreen native `:diffthis` review tabpage (`<CR>` or `:WardenReview`) for
line-by-line review and inline comments.

It has zero mandatory Lua plugin dependencies and connects over stdio JSON-RPC to `@xbghc/warden`
(`warden rpc`), sharing `~/.config/warden/config.json` (falling back to global VS Code User
`settings.json`) and the folder's saved tasks, live runs, persisted submissions and branch plans
(`$XDG_DATA_HOME/warden/<id>/`) live with the `warden` CLI and the VS Code extension.

## Install

1. Install the Warden CLI (`>= 1.9.0`) on `PATH`:

```sh
npm install -g @xbghc/warden
```

2. Add `xbghc/warden` to `lazy.nvim`:

```lua
{
  "xbghc/warden",
  config = function(plugin)
    vim.opt.rtp:append(plugin.dir .. "/packages/nvim")
    require("warden").setup({})
  end,
}
```

Optional statusline or `lualine.nvim` indicator:

```lua
-- Native statusline:
require("warden").statusline() -- e.g. "[Warden] 1 review · 1 running [3x]" (empty when idle)

-- lualine.nvim:
table.insert(opts.sections.lualine_x, require("warden").lualine_component())
```

## Surfaces

### Mini task prompt (`<leader>wn` / `:WardenNew`)

Opens a centered compact input float (`<CR>` starts the task immediately and closes the float,
`<C-j>` adds a newline, `<Up>` / `<Down>` switches between previous inputs while preserving any
unsaved draft, `<M-m>` or `M` in Normal mode toggles Multi-Run `N×`, `<Esc>` cancels).
`:Warden <prompt>` and `:WardenNew <prompt>` start immediately without opening an input window, and
`:Warden! <prompt>` forces Multi-Run for that task.

### TODO comments (`<leader>wt` / `:WardenTodo` and `<leader>wT` / `:WardenTodos`)

- `<leader>wt` (`:WardenTodo`) inspects the cursor line for a `TODO` or `FIXME` comment, creates a
  task and starts its agent run immediately in the background (`:WardenTodo!` forces Multi-Run for
  that comment even when global Multi-Run is off).
- `<leader>wT` (`:WardenTodos`) scans the folder for `TODO` and `FIXME` comments and opens them in
  `vim.ui.select` (compatible with Telescope, `fzf-lua` and `snacks.picker`).

### Floating Cockpit (`<leader>ww` / `:Warden`)

Opens a centered dual-pane floating panel:

- **Left pane**: filter views (`1:Active`, `2:Review`, `3:Applied`, `4:Branches`), task rows with
  status indicators (`*` Ready for Review, `~` Running, `!` Failed / No Submission, `+` Applied,
  `-` Stopped), and indented Multi-Run candidate rows (`[1:Minimal *]`, `[2:Thorough *]`) under the
  selected task.
- **Right pane**: live `diff`-highlighted preview showing the candidate's status, branch, optional
  per-slot prompt, submission summary, unmatched-edit notices, changed-files folder tree and
  unified diff.

| Key | Action in Cockpit |
| --- | --- |
| `j` / `k` | Select task or candidate row |
| `1` / `2` / `3` / `4` | Switch `Active`, `Review`, `Applied`, `Branches` view |
| `<Tab>` / `<S-Tab>` (`]a` / `[a`) | Cycle Multi-Run candidate slots |
| `<CR>` | Close Cockpit and open Fullscreen Native Dual-Pane Review Diff |
| `a` | Accept selected candidate (refuses when target buffers have unsaved changes; runs `:checktime` after writing) |
| `r` | Reject and discard selected candidate (removes task if no candidates remain; use `gc` in Review Diff to request changes) |
| `x` / `X` | Stop selected candidate / Stop all running candidates of the task |
| `d` / `R` | Delete task (with confirmation) / Rename task |
| `b` | Move task from another branch to the checked-out branch |
| `<M-k>` / `<M-j>` | Reorder task up / down |
| `n` / `M` | New task prompt / Toggle Multi-Run (`N×`) |
| `<C-d>` / `<C-u>` | Scroll unified diff preview pane |
| `q` / `<Esc>` | Hide Cockpit |

### Fullscreen Native Review Diff (`<CR>` / `<leader>wr` / `:WardenReview`)

Opens a dedicated Neovim tabpage comparing your current file on the left against a read-only
`warden://proposed/...` snapshot buffer on the right with native `:diffthis` and full file-type
syntax / Treesitter highlighting (new files compare against an empty read-only base buffer).

| Key | Action in Review Diff Tabpage |
| --- | --- |
| `]c` / `[c` | Jump between native diff hunks |
| `]f` / `[f` | Switch to next / previous changed file in the submission |
| `]a` / `[a` (`<Tab>` / `<S-Tab>`) | Switch Multi-Run candidates live in place |
| `ga` | Accept current candidate, reload open buffers (`:checktime`) and close the review tabpage |
| `gr` | Reject and discard current candidate (use `gc` inline comments to request modifications) |
| `gc` (Normal or Visual) | Open an anchored inline comment float for the cursor line or Visual selection (`current` or `proposed` side). Sends immediately if the candidate is waiting, or queues with a `[Queued]` virtual line extmark while the agent is working and flushes automatically on the next `submit`. Open diff snapshots refresh live when the revised submission arrives. |
| `gC` | Cancel a queued inline comment on the current line |
| `q` | Run `diffoff`, clear review extmarks, close the review tabpage and return to your previous tabpage |

When a saved file on disk changes under the checked-out branch while a submission is waiting for
review, `warden rpc` re-checks the candidate's edit list automatically: conflicting edits start a
stateless revision turn immediately, while non-conflicting saves refresh the Cockpit preview and
open `:WardenReview` diff buffers in place without stealing focus. Unsaved Neovim buffers and
branch checkouts never trigger re-proposal. Persisted **Ready for Review** submissions survive
Neovim restarts and sync live with tasks started from the `warden` CLI or VS Code.
