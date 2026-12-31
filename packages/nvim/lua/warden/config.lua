local M = {}

M.defaults = {
  -- Command to launch the Warden stdio JSON-RPC host. Defaults to `{"warden", "rpc"}` on PATH,
  -- falling back automatically to the local monorepo build `packages/cli/dist/cli.cjs` if present.
  cmd = nil,
  -- Optional explicit user configuration path (`--config`).
  config_path = nil,
  -- Optional workspace folder override; defaults to the current working directory.
  cwd = nil,
  -- Initial Multi-Run preference when `multiRunAgents` is configured.
  multi_run = false,
  -- Show a one-time `vim.notify` alert when a background submission reaches Ready for Review.
  notify_on_review = true,
  -- Draw a plan as a picture beside its source: "auto" in terminals known to show pictures (kitty,
  -- Ghostty, Rex), true in any terminal, false for a list of the steps instead.
  plan_picture = "auto",
  -- Floating Cockpit geometry (fractions of editor columns/lines).
  float = {
    width = 0.86,
    height = 0.78,
    border = "rounded",
  },
  -- Set `keymaps = false` to disable global mappings and bind `:Warden*` commands yourself.
  keymaps = {
    cockpit = "<leader>ww",
    new_task = "<leader>wn",
    review = "<leader>wr",
    implement_todo = "<leader>wt",
    list_todos = "<leader>wT",
    toggle_multi = "<leader>wm",
    plan = "<leader>wp",
  },
}

M.options = vim.deepcopy(M.defaults)

function M.apply_highlights()
  local set = function(name, spec)
    spec.default = true
    vim.api.nvim_set_hl(0, name, spec)
  end
  set("WardenAccent", { link = "Title" })
  set("WardenReady", { link = "DiagnosticOk" })
  set("WardenRunning", { link = "DiagnosticWarn" })
  set("WardenError", { link = "DiagnosticError" })
  set("WardenMuted", { link = "Comment" })
  set("WardenTabActive", { link = "PmenuSel" })
  set("WardenTabIdle", { link = "StatusLineNC" })
  set("WardenCandActive", { link = "Search" })
  set("WardenCandIdle", { link = "Visual" })
  set("WardenFileSelected", { bold = true })
  set("WardenCommentQueued", { link = "DiagnosticInfo" })
  set("WardenCommentSent", { link = "Comment" })
end

--- A file's path relative to the folder Warden works in, or its full path outside that folder.
function M.relative_path(name, cwd)
  local file = vim.fs.normalize(vim.fn.fnamemodify(name, ":p"))
  local folder = vim.fs.normalize(vim.fn.fnamemodify(cwd or M.options.cwd or vim.fn.getcwd(), ":p")):gsub("/+$", "")
  local windows = vim.fn.has("win32") == 1
  local cmp_file = windows and file:lower() or file
  local cmp_folder = windows and folder:lower() or folder
  if cmp_file:sub(1, #cmp_folder + 1) == cmp_folder .. "/" then
    return file:sub(#folder + 2)
  end
  return file
end

function M.setup(opts)
  M.options = vim.tbl_deep_extend("force", vim.deepcopy(M.defaults), opts or {})
  M.apply_highlights()
  return M.options
end

return M
