# Neovim

`warden.nvim` (`packages/nvim`) is Warden's native Neovim 0.10+ frontend. It implements the
**Floating Cockpit** workflow: zero permanent sidebars while you write code, a centered dual-pane
floating cockpit (`<leader>ww`) for quick unified-diff triage and Multi-Run candidate switching,
and an on-demand fullscreen native `:diffthis` review tabpage (`<CR>` or `:WardenReview`) for
line-by-line review and inline comments.

It has zero mandatory Lua plugin dependencies and connects over stdio JSON-RPC to `@xbghc/warden`
(`warden rpc`), sharing `~/.config/warden/config.json` (falling back to global VS Code User
`settings.json`) and the folder's saved tasks, live runs and persisted submissions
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

### Plans (`<leader>wp` / `:WardenPlan`)

Opens the current `.d2` file, or the one named after `:WardenPlan`, as a [plan](workflow.md#plans):
the source stays on the left and its picture appears in a window on the right. Done steps are
green, and the step under the cursor has a thick border. The picture is redrawn on save.

| Key | Action in the plan's source |
| --- | --- |
| `<leader>wt` (`:WardenTodo`) | Start the step under the cursor (`:WardenTodo!` forces Multi-Run); the file must be saved |
| `q` (in the picture) | Close the picture; closing either window does the same |

Drawing needs `d2` and either `rsvg-convert` (librsvg) or ImageMagick on the `PATH` of `warden rpc`,
and a terminal with the kitty graphics protocol's Unicode placeholders. In tmux it also needs
`set -g allow-passthrough on`. Otherwise the window lists the steps as `warden plan` does and says
what is missing. `plan_picture = "auto"` draws in kitty, Ghostty and Rex; set it to `true` for another
terminal that shows pictures, or to `false` for the list. Arrows in a circle and other mistakes are
shown as diagnostics in the source. Plans need a `warden` CLI of the plugin's own release or a later
one.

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
| `<CR>` | Close Cockpit and open the Fullscreen Native Review Diff |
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

A file panel at the far left lists the candidate's changed files, laid out and keyed like
`diffview.nvim`'s. It needs no Git repository: the list, each file's status (`M` modified, `A` new
file) and its added and removed line counts come from the submission itself; the counts are left
out while an edit of the submission no longer matches and the agent repairs it. Files are shown as
a directory tree, directories first, or as a flat list in submission order, and the review opens on
the panel's first file. The panel only navigates: a decision covers the whole submission, so no key
accepts, rejects or restores a single file.

Hiding the panel (`<leader>b`, or closing its window) or switching its listing holds for the rest
of the Neovim session. In a terminal narrower than 115 columns the panel stays hidden so each diff
pane keeps at least 40 columns, and comes back when the terminal is wide enough; `<leader>b` and
`<leader>e` show it regardless. Closing either diff pane closes the review.

| Key | Action in Review Diff Tabpage |
| --- | --- |
| `]c` / `[c` | Jump between native diff hunks |
| `<Tab>` / `<S-Tab>` (`]f` / `[f`) | Open the next / previous changed file, in the panel's order |
| `<leader>e` | Move the cursor to the file panel, showing it when hidden |
| `<leader>b` | Show or hide the file panel |
| `]a` / `[a` | Switch Multi-Run candidates live in place |
| `ga` | Accept current candidate, reload open buffers (`:checktime`) and close the review tabpage |
| `gr` | Reject and discard current candidate (use `gc` inline comments to request modifications) |
| `gc` (Normal or Visual) | Open an anchored inline comment float for the cursor line or Visual selection (`current` or `proposed` side). Sends immediately if the candidate is waiting, or queues with a `[Queued]` virtual line extmark while the agent is working and flushes automatically on the next `submit`. Open diff snapshots refresh live when the revised submission arrives. |
| `gC` | Cancel a queued inline comment on the current line |
| `q` | Run `diffoff`, clear review extmarks, close the review tabpage and return to your previous tabpage |

| Key | Action in the file panel |
| --- | --- |
| `j` / `k` (`<Down>` / `<Up>`) | Move the cursor to the next / previous file entry |
| `<CR>` / `o` / `l` / double click | Open the diff of the entry under the cursor; the cursor stays in the panel |
| `i` | Switch between the directory tree and the flat list |
| `<Tab>` / `<S-Tab>`, `]f` / `[f`, `]a` / `[a`, `<leader>e`, `<leader>b`, `ga`, `gr`, `q` | As in the diff panes |

To review from a shell, start Neovim on the review: `nvim +WardenReview` opens the first waiting
submission of the checked-out branch, wherever its task was started.

When a saved file on disk changes under the checked-out branch while a submission is waiting for
review, `warden rpc` re-checks the candidate's edit list automatically: conflicting edits start a
stateless revision turn immediately, while non-conflicting saves refresh the Cockpit preview and
open `:WardenReview` diff buffers in place without stealing focus. Unsaved Neovim buffers and
branch checkouts never trigger re-proposal. Persisted **Ready for Review** submissions survive
Neovim restarts and sync live with tasks started from the `warden` CLI or VS Code.
