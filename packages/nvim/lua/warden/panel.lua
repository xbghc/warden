-- File panel of the review tabpage: the changed files of one candidate's submission, as a tree or a
-- flat list. It only navigates. A decision covers the whole submission, so no key here acts on one file.

local M = {
  WIDTH = 35,
  -- Narrower than this, the panel would leave each diff pane under 40 columns, so it starts hidden.
  MIN_COLUMNS = 115,
  ns = vim.api.nvim_create_namespace("warden_review_panel"),
  -- Kept for the Neovim session so the next review opens the way the user left the last one.
  prefs = { visible = true, listing = "tree" },
}

local text_diff = (vim.text and vim.text.diff) or vim.diff

local function sort_by_name(list)
  table.sort(list, function(a, b)
    local la, lb = a.name:lower(), b.name:lower()
    if la ~= lb then
      return la < lb
    end
    return a.name < b.name
  end)
end

--- Group files by directory. Directories come before files, both sorted by name, and a chain of
--- directories that hold nothing but one directory is joined into one node.
--- @return table[] entries `{ kind = "dir", label, entries }` or `{ kind = "file", name, idx, file }`
function M.tree(files)
  local root = { dirs = {}, dir_map = {}, files = {} }
  for idx, f in ipairs(files or {}) do
    local norm = tostring(f.path or ""):gsub("\\", "/"):gsub("^/+", ""):gsub("/+$", "")
    if norm ~= "" then
      local parts = vim.split(norm, "/", { plain = true })
      local fname = table.remove(parts)
      local cur = root
      for _, seg in ipairs(parts) do
        if seg ~= "" then
          local child = cur.dir_map[seg]
          if not child then
            child = { name = seg, dirs = {}, dir_map = {}, files = {} }
            cur.dir_map[seg] = child
            table.insert(cur.dirs, child)
          end
          cur = child
        end
      end
      table.insert(cur.files, { name = fname, idx = idx, file = f })
    end
  end

  local function entries_of(node)
    sort_by_name(node.dirs)
    sort_by_name(node.files)
    local entries = {}
    for _, d in ipairs(node.dirs) do
      local label = d.name
      local cur = d
      while #cur.files == 0 and #cur.dirs == 1 do
        cur = cur.dirs[1]
        label = label .. "/" .. cur.name
      end
      table.insert(entries, { kind = "dir", label = label .. "/", entries = entries_of(cur) })
    end
    for _, f in ipairs(node.files) do
      table.insert(entries, { kind = "file", name = f.name, idx = f.idx, file = f.file })
    end
    return entries
  end

  return entries_of(root)
end

--- Rows of the panel in display order.
--- @return table[] rows `{ kind = "dir", depth, label }` or `{ kind = "file", depth, name, idx, file }`
function M.rows(files, listing)
  local rows = {}
  if listing == "list" then
    for idx, f in ipairs(files or {}) do
      table.insert(rows, { kind = "file", depth = 0, name = tostring(f.path or ""), idx = idx, file = f })
    end
    return rows
  end
  local function walk(entries, depth)
    for _, entry in ipairs(entries) do
      if entry.kind == "dir" then
        table.insert(rows, { kind = "dir", depth = depth, label = entry.label })
        walk(entry.entries, depth + 1)
      else
        table.insert(rows, { kind = "file", depth = depth, name = entry.name, idx = entry.idx, file = entry.file })
      end
    end
  end
  walk(M.tree(files), 0)
  return rows
end

--- File indices in the order the panel shows them; stepping between files follows this order.
function M.order(files, listing)
  local order = {}
  for _, row in ipairs(M.rows(files, listing or M.prefs.listing)) do
    if row.kind == "file" then
      table.insert(order, row.idx)
    end
  end
  return order
end

local function line_count(text)
  if not text or text == "" then
    return 0
  end
  local _, newlines = text:gsub("\n", "")
  return text:sub(-1) == "\n" and newlines or newlines + 1
end

-- Line counts are remembered per path: a state update carries every file's text again, and
-- comparing two unchanged strings is far cheaper than diffing them.
local function stats_of(file, cache)
  local hit = cache[file.path]
  if hit and hit.original == file.original and hit.proposed == file.proposed then
    return hit.added, hit.removed
  end
  local added, removed = 0, 0
  if file.original == nil then
    added = line_count(file.proposed)
  else
    local ok, hunks = pcall(text_diff, file.original, file.proposed or "", { result_type = "indices" })
    if ok and type(hunks) == "table" then
      for _, hunk in ipairs(hunks) do
        removed = removed + hunk[2]
        added = added + hunk[4]
      end
    end
  end
  cache[file.path] = { original = file.original, proposed = file.proposed, added = added, removed = removed }
  return added, removed
end

local function is_win(win)
  return win ~= nil and vim.api.nvim_win_is_valid(win)
end

--- True while the panel window of this review session is on screen.
function M.is_open(state)
  return state ~= nil and is_win(state.win)
end

--- Open the panel window at the far left of the current tabpage, which must be the review tabpage.
--- `handlers` are the review session's actions; the panel owns no review state of its own.
function M.open(state, handlers)
  if M.is_open(state) then
    return
  end
  local buf = vim.api.nvim_create_buf(false, true)
  vim.bo[buf].buftype = "nofile"
  vim.bo[buf].bufhidden = "wipe"
  vim.bo[buf].swapfile = false
  vim.bo[buf].filetype = "WardenFiles"
  vim.bo[buf].modifiable = false

  local prev_win = vim.api.nvim_get_current_win()
  vim.cmd("noautocmd topleft " .. M.WIDTH .. "vsplit")
  local win = vim.api.nvim_get_current_win()
  vim.api.nvim_win_set_buf(win, buf)
  for name, value in pairs({
    winfixwidth = true,
    number = false,
    relativenumber = false,
    signcolumn = "no",
    foldcolumn = "0",
    wrap = false,
    list = false,
    spell = false,
    cursorline = true,
    winbar = "",
    diff = false,
    scrollbind = false,
    cursorbind = false,
  }) do
    vim.api.nvim_set_option_value(name, value, { win = win })
  end
  if is_win(prev_win) then
    vim.api.nvim_set_current_win(prev_win)
  end
  -- The split took its columns from one diff pane only; give both panes the same width again.
  vim.cmd("wincmd =")

  -- A panel window the user closes with `:q` or `<C-w>c` is a panel the user hid.
  vim.api.nvim_create_autocmd("WinClosed", {
    pattern = tostring(win),
    once = true,
    callback = function()
      if state.win == win then
        state.win = nil
        state.buf = nil
        handlers.hidden()
      end
    end,
  })

  state.win = win
  state.buf = buf
  state.rows = {}
  state.lines = nil
  state.selected_idx = nil
  state.selected_line = nil
  state.cache = state.cache or {}

  local function map(lhs, rhs, desc)
    vim.keymap.set("n", lhs, rhs, { buffer = buf, nowait = true, silent = true, desc = desc })
  end
  local function file_row_at_cursor()
    local row = state.rows[vim.api.nvim_win_get_cursor(win)[1]]
    return row and row.kind == "file" and row or nil
  end
  local function move(delta)
    local line = vim.api.nvim_win_get_cursor(win)[1]
    local target = line + delta
    while state.rows[target] and state.rows[target].kind ~= "file" do
      target = target + delta
    end
    if state.rows[target] then
      vim.api.nvim_win_set_cursor(win, { target, 0 })
    end
  end
  local function select_at_cursor()
    local row = file_row_at_cursor()
    if row then
      handlers.select(row.idx)
    end
  end

  for _, lhs in ipairs({ "j", "<Down>" }) do
    map(lhs, function()
      move(1)
    end, "Next Warden changed file entry")
  end
  for _, lhs in ipairs({ "k", "<Up>" }) do
    map(lhs, function()
      move(-1)
    end, "Previous Warden changed file entry")
  end
  for _, lhs in ipairs({ "<CR>", "o", "l", "<2-LeftMouse>" }) do
    map(lhs, select_at_cursor, "Open the diff for the Warden changed file")
  end
  map("i", handlers.toggle_listing, "Toggle Warden changed files between tree and list")
  map("<Tab>", function()
    handlers.step_file(1)
  end, "Next Warden changed file")
  map("<S-Tab>", function()
    handlers.step_file(-1)
  end, "Previous Warden changed file")
  map("]f", function()
    handlers.step_file(1)
  end, "Next Warden changed file")
  map("[f", function()
    handlers.step_file(-1)
  end, "Previous Warden changed file")
  map("]a", function()
    handlers.step_candidate(1)
  end, "Next Warden candidate")
  map("[a", function()
    handlers.step_candidate(-1)
  end, "Previous Warden candidate")
  map("<leader>e", handlers.focus_panel, "Focus Warden changed files")
  map("<leader>b", handlers.toggle_panel, "Toggle Warden changed files")
  map("ga", handlers.accept, "Accept Warden candidate edits")
  map("gr", handlers.reject, "Reject Warden candidate edits")
  map("q", handlers.close, "Close Warden review diff")
end

--- Close the panel window and forget it; the review tabpage stays.
function M.close(state)
  if not state then
    return
  end
  local win = state.win
  -- Cleared first, so the WinClosed handler can tell this close from one the user made.
  state.win = nil
  if is_win(win) then
    pcall(vim.api.nvim_win_close, win, true)
  end
  state.buf = nil
  state.rows = {}
  state.lines = nil
  state.selected_idx = nil
  state.selected_line = nil
end

--- Draw `files` and mark `selected_idx`. Never changes the current window; moves the panel cursor
--- only when the selected file or its row changed, so a background refresh leaves a browsing cursor alone.
function M.render(state, files, selected_idx)
  if not M.is_open(state) or not state.buf or not vim.api.nvim_buf_is_valid(state.buf) then
    return
  end
  files = files or {}
  local rows = M.rows(files, M.prefs.listing)
  local lines = { string.format("Changes (%d)", #files) }
  local marks = { { 0, 0, #lines[1], "WardenAccent" } }
  local by_line = {}
  local selected_line

  for _, row in ipairs(rows) do
    local indent = string.rep("  ", row.depth)
    local lnum = #lines
    if row.kind == "dir" then
      table.insert(lines, indent .. row.label)
      table.insert(marks, { lnum, #indent, #lines[#lines], "Directory" })
    else
      local file = row.file
      local status = file.create and "A" or "M"
      local text = indent .. status .. " " .. row.name
      table.insert(marks, { lnum, #indent, #indent + 1, file.create and "WardenReady" or "WardenRunning" })
      if row.idx == selected_idx then
        selected_line = lnum + 1
        table.insert(marks, { lnum, #indent + 2, #text, "WardenFileSelected" })
      end
      -- No proposed text means some edit of the submission no longer matches; the agent is asked to
      -- repair it, and until then no file of the submission has line counts.
      if file.proposed ~= nil then
        local added, removed = stats_of(file, state.cache)
        if added > 0 then
          local part = " +" .. added
          table.insert(marks, { lnum, #text + 1, #text + #part, "WardenReady" })
          text = text .. part
        end
        if removed > 0 then
          local part = " -" .. removed
          table.insert(marks, { lnum, #text + 1, #text + #part, "WardenError" })
          text = text .. part
        end
      end
      table.insert(lines, text)
    end
    by_line[lnum + 1] = row
  end

  -- Paths that left the submission must not keep their texts alive in the cache.
  local live = {}
  for _, f in ipairs(files) do
    live[f.path] = true
  end
  for path in pairs(state.cache) do
    if not live[path] then
      state.cache[path] = nil
    end
  end

  state.rows = by_line
  local text_changed = not vim.deep_equal(state.lines, lines)
  if text_changed then
    vim.bo[state.buf].modifiable = true
    vim.api.nvim_buf_set_lines(state.buf, 0, -1, false, lines)
    vim.bo[state.buf].modifiable = false
    state.lines = lines
  end
  vim.api.nvim_buf_clear_namespace(state.buf, M.ns, 0, -1)
  for _, mark in ipairs(marks) do
    pcall(vim.api.nvim_buf_set_extmark, state.buf, M.ns, mark[1], mark[2], { end_col = mark[3], hl_group = mark[4] })
  end

  if selected_line and (state.selected_idx ~= selected_idx or state.selected_line ~= selected_line) then
    pcall(vim.api.nvim_win_set_cursor, state.win, { selected_line, 0 })
  end
  state.selected_idx = selected_idx
  state.selected_line = selected_line
end

return M
