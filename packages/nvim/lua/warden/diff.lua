local config = require("warden.config")
local panel = require("warden.panel")
local rpc = require("warden.rpc")

local M = {
  session = nil, -- { tabpage, origin_tab, task_id, run_id, file_idx, left_win, right_win, left_buf, right_buf, left_is_scratch, sent_comments = {}, panel = {} }
  input_history = { task = {}, comment = {} },
  ns = vim.api.nvim_create_namespace("warden_review_diff"),
}

local MAX_INPUT_HISTORY = 50

function M.record_input_history(bucket, raw_text)
  local trimmed = vim.trim(raw_text or "")
  if trimmed == "" then
    return
  end
  local key = bucket or "task"
  local list = M.input_history[key]
  if not list then
    list = {}
    M.input_history[key] = list
  end
  for i = #list, 1, -1 do
    if list[i] == trimmed then
      table.remove(list, i)
    end
  end
  table.insert(list, trimmed)
  while #list > MAX_INPUT_HISTORY do
    table.remove(list, 1)
  end
end

local function text_to_lines(text)
  if not text or text == "" then
    return {}
  end
  local normalized = text:gsub("\r\n", "\n")
  if normalized:sub(-1) == "\n" then
    normalized = normalized:sub(1, -2)
  end
  return vim.split(normalized, "\n", { plain = true })
end

local function index_of(list, value)
  for pos, item in ipairs(list) do
    if item == value then
      return pos
    end
  end
  return nil
end

local function find_task(state, task_id)
  if not state or not state.tasks then
    return nil
  end
  if task_id then
    for _, task in ipairs(state.tasks) do
      if task.id == task_id then
        return task
      end
    end
  end
  for _, task in ipairs(state.tasks) do
    if task.onCurrentBranch and task.status == "review" then
      return task
    end
  end
  return nil
end

local function pick_candidate(task, run_id)
  local cands = task.candidates or {}
  if #cands == 0 then
    return nil, 0
  end
  if run_id then
    for idx, cand in ipairs(cands) do
      if cand.runId == run_id then
        return cand, idx
      end
    end
  end
  for idx, cand in ipairs(cands) do
    if cand.status == "review" then
      return cand, idx
    end
  end
  return cands[1], 1
end

local function norm_path(p)
  local full = vim.fn.fnamemodify(p, ":p")
  local real = vim.uv.fs_realpath(full)
  if not real then
    local parent = vim.fn.fnamemodify(full, ":h")
    local tail = vim.fn.fnamemodify(full, ":t")
    local real_parent = parent ~= "" and vim.uv.fs_realpath(parent) or nil
    if real_parent and tail ~= "" then
      real = real_parent .. "/" .. tail
    else
      real = full
    end
  end
  local n = vim.fs.normalize(real):gsub("/+$", "")
  if vim.fn.has("win32") == 1 then
    n = n:lower()
  end
  return n
end

function M.dirty_target_buffers(cwd, files)
  local dirty = {}
  local targets = {}
  for _, file in ipairs(files or {}) do
    local abs = file.absolute or (cwd .. "/" .. file.path)
    targets[norm_path(abs)] = file.path
  end
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    if vim.api.nvim_buf_is_loaded(buf) and vim.bo[buf].buftype == "" and vim.bo[buf].modified then
      local buf_name = vim.api.nvim_buf_get_name(buf)
      if buf_name ~= "" then
        local key = norm_path(buf_name)
        if targets[key] then
          table.insert(dirty, targets[key])
        end
      end
    end
  end
  return dirty
end

function M.reload_applied_buffers(cwd, written_files, preview_files)
  local abs_by_path = {}
  for _, f in ipairs(preview_files or {}) do
    if f.path and f.absolute then
      abs_by_path[f.path] = f.absolute
    end
  end
  if M.session and M.session.last_files then
    for _, f in ipairs(M.session.last_files) do
      if f.path and f.absolute and not abs_by_path[f.path] then
        abs_by_path[f.path] = f.absolute
      end
    end
  end
  local targets = {}
  for _, rel in ipairs(written_files or {}) do
    local abs = abs_by_path[rel] or (cwd .. "/" .. rel)
    targets[norm_path(abs)] = true
  end
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    if vim.api.nvim_buf_is_loaded(buf) and vim.bo[buf].buftype == "" and not vim.bo[buf].modified then
      local buf_name = vim.api.nvim_buf_get_name(buf)
      if buf_name ~= "" and targets[norm_path(buf_name)] then
        pcall(vim.api.nvim_buf_call, buf, function()
          vim.cmd("silent! edit!")
        end)
      end
    end
  end
  pcall(vim.cmd, "checktime")
end

function M.open_mini_input(opts, on_submit)
  local width = math.min(opts.width or 68, math.max(36, vim.o.columns - 8))
  local height = opts.height or 3
  local buf = vim.api.nvim_create_buf(false, true)
  vim.bo[buf].buftype = "nofile"
  vim.bo[buf].bufhidden = "wipe"
  vim.bo[buf].swapfile = false
  vim.bo[buf].filetype = "markdown"

  local win_opts = {
    style = "minimal",
    border = config.options.float.border or "rounded",
    width = width,
    height = height,
    title = " " .. (opts.title or "Warden") .. " ",
    title_pos = "left",
    footer = " " .. (opts.footer or "<CR>:Submit  <C-j>:Newline  <Esc>:Cancel") .. " ",
    footer_pos = "right",
    zindex = 90,
  }
  if opts.relative == "cursor" then
    win_opts.relative = "cursor"
    win_opts.row = 1
    win_opts.col = 0
  else
    win_opts.relative = "editor"
    win_opts.row = math.max(1, math.floor((vim.o.lines - height) / 2) - 2)
    win_opts.col = math.max(1, math.floor((vim.o.columns - width) / 2))
  end

  local prev_win = vim.api.nvim_get_current_win()
  local win = vim.api.nvim_open_win(buf, true, win_opts)
  vim.wo[win].wrap = true

  local history_key = opts.history or "task"
  if not M.input_history[history_key] then
    M.input_history[history_key] = {}
  end
  local entries = M.input_history[history_key]
  local hist_idx = #entries + 1
  local draft = ""
  local edits = {}
  local chain_active = false
  local applying_history = false
  local expected_cursor = nil

  local function buf_text()
    return table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
  end

  local function save_current_value(cur)
    if hist_idx > #entries then
      draft = cur
    elseif cur ~= entries[hist_idx] then
      edits[hist_idx] = cur
    else
      edits[hist_idx] = nil
    end
  end

  local function set_buf_text(text)
    applying_history = true
    local new_lines = vim.split(text, "\n", { plain = true })
    if #new_lines == 0 then
      new_lines = { "" }
    end
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, new_lines)
    local last_row = #new_lines
    local last_col = #new_lines[last_row]
    expected_cursor = { last_row, last_col }
    if vim.api.nvim_win_is_valid(win) then
      vim.api.nvim_win_set_cursor(win, { last_row, last_col })
    end
    applying_history = false
  end

  local function move_cursor_line(delta)
    if not vim.api.nvim_win_is_valid(win) then
      return
    end
    local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    local row, col = unpack(vim.api.nvim_win_get_cursor(win))
    local target_row = row + delta
    if target_row >= 1 and target_row <= #lines then
      expected_cursor = nil
      chain_active = false
      vim.api.nvim_win_set_cursor(win, { target_row, math.min(col, #(lines[target_row] or "")) })
    end
  end

  local function step_up()
    if not vim.api.nvim_win_is_valid(win) then
      return
    end
    local row = vim.api.nvim_win_get_cursor(win)[1]
    if #entries == 0 or (not chain_active and row > 1) then
      move_cursor_line(-1)
      return
    end
    if hist_idx <= 1 then
      if not chain_active then
        move_cursor_line(-1)
      end
      return
    end
    save_current_value(buf_text())
    hist_idx = hist_idx - 1
    local next_val = edits[hist_idx]
    if next_val == nil then
      next_val = entries[hist_idx]
    end
    set_buf_text(next_val)
    chain_active = true
  end

  local function step_down()
    if not vim.api.nvim_win_is_valid(win) then
      return
    end
    local line_count = vim.api.nvim_buf_line_count(buf)
    local row = vim.api.nvim_win_get_cursor(win)[1]
    if hist_idx > #entries or (not chain_active and row < line_count) then
      move_cursor_line(1)
      return
    end
    save_current_value(buf_text())
    hist_idx = hist_idx + 1
    if hist_idx > #entries then
      hist_idx = #entries + 1
      set_buf_text(draft)
      expected_cursor = nil
      chain_active = false
      return
    end
    local next_val = edits[hist_idx]
    if next_val == nil then
      next_val = entries[hist_idx]
    end
    set_buf_text(next_val)
    chain_active = true
  end

  vim.api.nvim_create_autocmd({ "TextChanged", "TextChangedI" }, {
    buffer = buf,
    callback = function()
      if applying_history then
        return
      end
      expected_cursor = nil
      chain_active = false
      local cur = buf_text()
      if hist_idx > #entries then
        draft = cur
      elseif cur == "" and draft == "" then
        hist_idx = #entries + 1
        edits = {}
      elseif cur ~= entries[hist_idx] then
        edits[hist_idx] = cur
      else
        edits[hist_idx] = nil
      end
    end,
  })

  vim.api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI" }, {
    buffer = buf,
    callback = function()
      if applying_history or not vim.api.nvim_win_is_valid(win) then
        return
      end
      if expected_cursor then
        local r, c = unpack(vim.api.nvim_win_get_cursor(win))
        local mode = vim.api.nvim_get_mode().mode
        local max_normal_col = math.max(0, expected_cursor[2] - 1)
        if r == expected_cursor[1] and (c == expected_cursor[2] or (mode:sub(1, 1) == "n" and c == max_normal_col)) then
          expected_cursor = nil
          return
        end
        expected_cursor = nil
      end
      chain_active = false
    end,
  })

  local closed = false
  local function close_input()
    if closed then
      return
    end
    closed = true
    pcall(vim.cmd, "stopinsert")
    if vim.api.nvim_win_is_valid(win) then
      pcall(vim.api.nvim_win_close, win, true)
    end
    if vim.api.nvim_win_is_valid(prev_win) then
      pcall(vim.api.nvim_set_current_win, prev_win)
    end
  end

  local function submit()
    if closed then
      return
    end
    local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    local text = vim.trim(table.concat(lines, "\n"))
    if text ~= "" then
      M.record_input_history(history_key, text)
    end
    close_input()
    on_submit(text)
  end

  vim.keymap.set({ "i", "n" }, "<CR>", submit, { buffer = buf, nowait = true, silent = true })
  vim.keymap.set({ "i", "n" }, "<Up>", step_up, { buffer = buf, nowait = true, silent = true })
  vim.keymap.set({ "i", "n" }, "<Down>", step_down, { buffer = buf, nowait = true, silent = true })
  vim.keymap.set("i", "<C-j>", function()
    local row, col = unpack(vim.api.nvim_win_get_cursor(win))
    local line = vim.api.nvim_get_current_line()
    local before = line:sub(1, col)
    local after = line:sub(col + 1)
    vim.api.nvim_buf_set_lines(buf, row - 1, row, false, { before, after })
    vim.api.nvim_win_set_cursor(win, { row + 1, 0 })
  end, { buffer = buf, nowait = true, silent = true })
  vim.keymap.set("n", "<Esc>", close_input, { buffer = buf, nowait = true, silent = true })
  vim.keymap.set("n", "q", close_input, { buffer = buf, nowait = true, silent = true })
  vim.keymap.set("i", "<C-c>", close_input, { buffer = buf, nowait = true, silent = true })

  if opts.on_open then
    opts.on_open(buf, win, win_opts)
  end
  if opts.start_insert ~= false then
    vim.cmd("startinsert")
  end
  return buf, win
end

function M.is_open()
  return M.session ~= nil and vim.api.nvim_tabpage_is_valid(M.session.tabpage)
end

local function render_comment_extmarks()
  local sess = M.session
  if not sess or not rpc.state then
    return
  end
  local task = find_task(rpc.state, sess.task_id)
  if not task then
    return
  end
  local cand = pick_candidate(task, sess.run_id)
  if not cand then
    return
  end
  local file = (cand.files or {})[sess.file_idx]
  local active_path = (file and file.path) or sess.file_path
  if not active_path then
    return
  end

  if sess.left_buf and vim.api.nvim_buf_is_valid(sess.left_buf) then
    vim.api.nvim_buf_clear_namespace(sess.left_buf, M.ns, 0, -1)
  end
  if sess.right_buf and vim.api.nvim_buf_is_valid(sess.right_buf) then
    vim.api.nvim_buf_clear_namespace(sess.right_buf, M.ns, 0, -1)
  end

  local function place(target_buf, line_1based, prefix, body, hl)
    if not target_buf or not vim.api.nvim_buf_is_valid(target_buf) then
      return
    end
    local count = math.max(1, vim.api.nvim_buf_line_count(target_buf))
    local row = math.min(math.max(0, line_1based - 1), count - 1)
    local single = body:gsub("\r?\n", " ")
    pcall(vim.api.nvim_buf_set_extmark, target_buf, M.ns, row, 0, {
      virt_lines = {
        { { "  " .. prefix .. " " .. single, hl } },
      },
      virt_lines_above = false,
    })
  end

  for _, item in ipairs(cand.queuedCommentItems or {}) do
    if item.path == active_path then
      local buf = item.side == "current" and sess.left_buf or sess.right_buf
      local range_label = item.endLine > item.startLine and string.format("L%d-%d", item.startLine, item.endLine)
        or string.format("L%d", item.startLine)
      place(buf, item.endLine, string.format("[Queued %s · gC:cancel]", range_label), item.body, "WardenCommentQueued")
    end
  end

  for _, item in ipairs(sess.sent_comments or {}) do
    if item.run_id == cand.runId and item.path == active_path then
      local buf = item.side == "current" and sess.left_buf or sess.right_buf
      place(buf, item.end_line, "[Sent to agent]", item.body, "WardenCommentSent")
    end
  end
end

local function update_winbars(task, cand, file, file_pos, total_files)
  local sess = M.session
  if not sess then
    return
  end
  local cand_parts = {}
  if task.multi then
    for idx, c in ipairs(task.candidates or {}) do
      local dot = c.status == "review" and "*" or (c.status == "running" and "~" or "-")
      if c.runId == cand.runId then
        table.insert(cand_parts, string.format("%%#WardenCandActive# [%d:%s%s] %%*", idx, c.label, dot))
      else
        table.insert(cand_parts, string.format("%%#WardenMuted# %d:%s%s %%*", idx, c.label, dot))
      end
    end
  end
  local cand_str = #cand_parts > 0 and (" │" .. table.concat(cand_parts, "")) or ""
  local left_bar = string.format(
    " %%#WardenAccent#Warden Review:%%* %s │ File %d/%d: %s (working tree)%s",
    task.title:gsub("%%", "%%%%"),
    file_pos,
    total_files,
    file.path:gsub("%%", "%%%%"),
    file.create and " [new file]" or ""
  )
  local right_bar = string.format(
    " %%#WardenReady#Proposed (%s)%%*%s │ <Tab>:File  ]a/[a:Cand  ga:Accept  gr:Reject  gc:Comment  q:Close",
    cand.label:gsub("%%", "%%%%"),
    cand_str
  )
  if sess.left_win and vim.api.nvim_win_is_valid(sess.left_win) then
    pcall(vim.api.nvim_set_option_value, "winbar", left_bar, { win = sess.left_win })
  end
  if sess.right_win and vim.api.nvim_win_is_valid(sess.right_win) then
    pcall(vim.api.nvim_set_option_value, "winbar", right_bar, { win = sess.right_win })
  end
end

local ReviewKeys = { "ga", "gr", "gc", "gC", "]f", "[f", "]a", "[a", "<Tab>", "<S-Tab>", "<leader>e", "<leader>b", "q" }

local function clear_real_buffer_Cleanup(buf)
  if not buf or not vim.api.nvim_buf_is_valid(buf) then
    return
  end
  vim.api.nvim_buf_clear_namespace(buf, M.ns, 0, -1)
  for _, lhs in ipairs(ReviewKeys) do
    pcall(vim.keymap.del, "n", lhs, { buffer = buf })
  end
  pcall(vim.keymap.del, "x", "gc", { buffer = buf })
end

function M.close()
  local sess = M.session
  M.session = nil
  pcall(vim.api.nvim_create_augroup, "WardenReviewDiff", { clear = true })
  if not sess then
    return
  end

  if sess.left_win and vim.api.nvim_win_is_valid(sess.left_win) then
    pcall(vim.api.nvim_set_option_value, "winbar", "", { win = sess.left_win })
    pcall(vim.api.nvim_win_call, sess.left_win, function()
      vim.cmd("diffoff")
    end)
  end
  if sess.right_win and vim.api.nvim_win_is_valid(sess.right_win) then
    pcall(vim.api.nvim_set_option_value, "winbar", "", { win = sess.right_win })
    pcall(vim.api.nvim_win_call, sess.right_win, function()
      vim.cmd("diffoff")
    end)
  end

  if sess.left_buf and not sess.left_is_scratch then
    clear_real_buffer_Cleanup(sess.left_buf)
  end

  -- Closed here because the review tabpage itself stays when it is the only tabpage left.
  panel.close(sess.panel)

  if vim.api.nvim_tabpage_is_valid(sess.tabpage) and #vim.api.nvim_list_tabpages() > 1 then
    if sess.origin_tab and vim.api.nvim_tabpage_is_valid(sess.origin_tab) and sess.origin_tab ~= sess.tabpage then
      pcall(vim.api.nvim_set_current_tabpage, sess.origin_tab)
    end
    local tab_nr = vim.api.nvim_tabpage_get_number(sess.tabpage)
    pcall(vim.cmd, "tabclose " .. tab_nr)
  end

  if sess.left_is_scratch and sess.left_buf and vim.api.nvim_buf_is_valid(sess.left_buf) then
    pcall(vim.api.nvim_buf_delete, sess.left_buf, { force = true })
  end
  if sess.right_buf and vim.api.nvim_buf_is_valid(sess.right_buf) then
    pcall(vim.api.nvim_buf_delete, sess.right_buf, { force = true })
  end
end

function M.submit_comment(body, opts)
  local sess = M.session
  if not sess or not rpc.state then
    return
  end
  local trimmed = vim.trim(body or "")
  if trimmed == "" then
    return
  end
  local task = find_task(rpc.state, sess.task_id)
  if not task then
    return
  end
  local cand = pick_candidate(task, sess.run_id)
  if not cand then
    return
  end
  local file = (cand.files or {})[sess.file_idx]
  local active_path = (file and file.path) or sess.file_path
  if not active_path then
    return
  end

  local start_line = (opts and opts.start_line) or vim.api.nvim_win_get_cursor(0)[1]
  local end_line = (opts and opts.end_line) or start_line
  if end_line < start_line then
    start_line, end_line = end_line, start_line
  end
  local side = (opts and opts.side) or (vim.api.nvim_get_current_win() == sess.left_win and "current" or "proposed")

  rpc.request("submitComment", {
    taskId = task.id,
    runId = cand.runId,
    path = active_path,
    startLine = start_line,
    endLine = end_line,
    side = side,
    body = trimmed,
  }, function(err, res)
    if err then
      vim.notify("Warden: " .. err, vim.log.levels.ERROR)
      return
    end
    if res and res.status == "sent" and M.session then
      table.insert(M.session.sent_comments, {
        run_id = cand.runId,
        path = active_path,
        end_line = end_line,
        side = side,
        body = trimmed,
      })
      vim.notify(string.format("Warden: comment sent to %s", cand.label), vim.log.levels.INFO)
    elseif res and res.status == "queued" then
      vim.notify(string.format("Warden: comment queued for %s (flushes on next submit)", cand.label), vim.log.levels.INFO)
    end
    render_comment_extmarks()
  end)
end

function M.accept_current()
  local sess = M.session
  if not sess or not rpc.state then
    return
  end
  local task = find_task(rpc.state, sess.task_id)
  if not task then
    return
  end
  local cand = pick_candidate(task, sess.run_id)
  if not cand or cand.status ~= "review" then
    vim.notify("Warden: no submission is waiting for review on this candidate.", vim.log.levels.WARN)
    return
  end
  local dirty = M.dirty_target_buffers(rpc.state.cwd, cand.files)
  if #dirty > 0 then
    vim.notify("Warden: save or revert " .. table.concat(dirty, ", ") .. " before accepting.", vim.log.levels.ERROR)
    return
  end
  rpc.request("acceptEdits", { taskId = task.id, runId = cand.runId }, function(err, res)
    if err then
      vim.notify("Warden: " .. err, vim.log.levels.ERROR)
      return
    end
    if res and res.applied then
      local cwd = rpc.state.cwd
      local known_files = cand.files or (sess and sess.last_files) or {}
      M.close()
      M.reload_applied_buffers(cwd, res.files, known_files)
      vim.notify(string.format("Warden: applied %s (%d file(s) written).", cand.label, #(res.files or {})), vim.log.levels.INFO)
    elseif res and res.stale then
      local reasons = {}
      for _, f in ipairs(res.stale) do
        table.insert(reasons, string.format("Edit #%d: %s", f.id, f.reason))
      end
      vim.notify("Warden: nothing applied (" .. table.concat(reasons, "; ") .. "). Asking agent to repair.", vim.log.levels.WARN)
    end
  end)
end

function M.reject_current()
  local sess = M.session
  if not sess or not rpc.state then
    return
  end
  local task = find_task(rpc.state, sess.task_id)
  if not task then
    return
  end
  local cand = pick_candidate(task, sess.run_id)
  if not cand or cand.status ~= "review" then
    vim.notify("Warden: no submission is waiting for review on this candidate.", vim.log.levels.WARN)
    return
  end
  local rejected_run_id = cand.runId
  local rejected_label = cand.label
  rpc.request("rejectEdits", { taskId = task.id, runId = rejected_run_id }, function(err, res)
    if err then
      vim.notify("Warden: " .. err, vim.log.levels.ERROR)
      return
    end
    if res and res.taskDeleted then
      M.close()
      vim.notify("Warden: rejected and discarded task.", vim.log.levels.INFO)
      return
    end
    vim.notify(string.format("Warden: rejected %s.", rejected_label), vim.log.levels.INFO)
    if not M.is_open() or not rpc.state then
      return
    end
    local updated = find_task(rpc.state, task.id)
    local next_cand
    for _, c in ipairs((updated and updated.candidates) or {}) do
      if c.runId ~= rejected_run_id and c.status == "review" and #(c.files or {}) > 0 then
        next_cand = c
        break
      end
    end
    if next_cand and M.session then
      M.session.run_id = next_cand.runId
      M.session.file_idx = nil
      M.session.file_path = nil
      M.session.last_sig = nil
      M.render_active({ focus = true })
    else
      M.close()
    end
  end)
end

local function attach_review_keymaps(buf)
  local map = function(mode, lhs, rhs, desc)
    vim.keymap.set(mode, lhs, rhs, { buffer = buf, nowait = true, silent = true, desc = desc })
  end

  map("n", "q", function()
    M.close()
  end, "Close Warden review diff")

  map("n", "ga", function()
    M.accept_current()
  end, "Accept Warden candidate edits")

  map("n", "gr", function()
    M.reject_current()
  end, "Reject Warden candidate edits")

  map("n", "]f", function()
    M.step_file(1)
  end, "Next Warden changed file")

  map("n", "[f", function()
    M.step_file(-1)
  end, "Previous Warden changed file")

  map("n", "]a", function()
    M.step_candidate(1)
  end, "Next Warden candidate")

  map("n", "[a", function()
    M.step_candidate(-1)
  end, "Previous Warden candidate")

  map("n", "<Tab>", function()
    M.step_file(1)
  end, "Next Warden changed file")

  map("n", "<S-Tab>", function()
    M.step_file(-1)
  end, "Previous Warden changed file")

  map("n", "<leader>e", function()
    M.focus_panel()
  end, "Focus Warden changed files")

  map("n", "<leader>b", function()
    M.toggle_panel()
  end, "Toggle Warden changed files")

  map("n", "gc", function()
    local sess = M.session
    if not sess or not rpc.state then
      return
    end
    local line = vim.api.nvim_win_get_cursor(0)[1]
    local side = vim.api.nvim_get_current_win() == sess.left_win and "current" or "proposed"
    local task = find_task(rpc.state, sess.task_id)
    local cand = task and pick_candidate(task, sess.run_id) or nil
    local active_files = cand and (#(cand.files or {}) > 0 and cand.files or (sess.last_files_run_id == cand.runId and sess.last_files or {})) or {}
    local file = active_files[sess.file_idx]
    if not file then
      return
    end
    M.open_mini_input({
      history = "comment",
      relative = "cursor",
      title = string.format("Comment (%s:%d · %s)", file.path, line, side),
      footer = "<CR>:Send/Queue  <C-j>:Newline  <Esc>:Cancel",
    }, function(text)
      if text ~= "" then
        M.submit_comment(text, { start_line = line, end_line = line, side = side })
      end
    end)
  end, "Add Warden inline review comment")

  map("x", "gc", function()
    local sess = M.session
    if not sess or not rpc.state then
      return
    end
    local l1 = vim.fn.line("v")
    local l2 = vim.fn.line(".")
    local start_line = math.min(l1, l2)
    local end_line = math.max(l1, l2)
    local side = vim.api.nvim_get_current_win() == sess.left_win and "current" or "proposed"
    vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("<Esc>", true, false, true), "nx", false)
    local task = find_task(rpc.state, sess.task_id)
    local cand = task and pick_candidate(task, sess.run_id) or nil
    local active_files = cand and (#(cand.files or {}) > 0 and cand.files or (sess.last_files_run_id == cand.runId and sess.last_files or {})) or {}
    local file = active_files[sess.file_idx]
    if not file then
      return
    end
    M.open_mini_input({
      history = "comment",
      relative = "cursor",
      title = string.format("Comment (%s:%d-%d · %s)", file.path, start_line, end_line, side),
      footer = "<CR>:Send/Queue  <C-j>:Newline  <Esc>:Cancel",
    }, function(text)
      if text ~= "" then
        M.submit_comment(text, { start_line = start_line, end_line = end_line, side = side })
      end
    end)
  end, "Add Warden range review comment")

  map("n", "gC", function()
    local sess = M.session
    if not sess or not rpc.state then
      return
    end
    local task = find_task(rpc.state, sess.task_id)
    local cand = task and pick_candidate(task, sess.run_id) or nil
    local active_files = cand and (#(cand.files or {}) > 0 and cand.files or (sess.last_files_run_id == cand.runId and sess.last_files or {})) or {}
    local file = active_files[sess.file_idx]
    local active_path = (file and file.path) or sess.file_path
    if not cand or not active_path then
      return
    end
    local side = vim.api.nvim_get_current_win() == sess.left_win and "current" or "proposed"
    local line = vim.api.nvim_win_get_cursor(0)[1]
    local target_id
    for _, item in ipairs(cand.queuedCommentItems or {}) do
      if item.path == active_path and item.side == side and line >= item.startLine and line <= item.endLine then
        target_id = item.id
        break
      end
    end
    if not target_id then
      vim.notify("Warden: no queued inline comment on this line.", vim.log.levels.INFO)
      return
    end
    rpc.request("deleteQueuedComment", { taskId = task.id, runId = cand.runId, commentId = target_id }, function(err, res)
      if err then
        vim.notify("Warden: " .. err, vim.log.levels.ERROR)
      elseif res and res.removed then
        vim.notify("Warden: cancelled queued inline comment.", vim.log.levels.INFO)
        render_comment_extmarks()
      end
    end)
  end, "Cancel queued Warden inline comment")
end

local function session_signature(task, cand, file)
  local cand_dots = {}
  for _, c in ipairs(task.candidates or {}) do
    table.insert(cand_dots, c.runId .. ":" .. tostring(c.status))
  end
  local queued_parts = {}
  for _, q in ipairs(cand.queuedCommentItems or {}) do
    table.insert(queued_parts, q.id)
  end
  return table.concat({
    task.id,
    task.title or "",
    cand.runId or "",
    cand.status or "",
    cand.statusLabel or "",
    tostring(#(cand.files or {})),
    file and file.path or "",
    file and tostring(file.create) or "",
    file and (file.original or "") or "",
    file and (file.proposed or "") or "",
    table.concat(cand_dots, ","),
    table.concat(queued_parts, ","),
  }, "\x1f")
end

local function render_session(opts)
  local should_focus = opts and opts.focus == true
  local sess = M.session
  if not sess or not vim.api.nvim_tabpage_is_valid(sess.tabpage) or not rpc.state then
    return
  end
  local task
  for _, row in ipairs(rpc.state.tasks or {}) do
    if row.id == sess.task_id then
      task = row
      break
    end
  end
  if not task or task.status == "applied" then
    local applied_paths = {}
    local preview_files = sess.last_files or {}
    if task and task.status == "applied" then
      for _, f in ipairs(preview_files) do
        if f.path then
          table.insert(applied_paths, f.path)
        end
      end
    end
    local cwd = rpc.state and rpc.state.cwd or nil
    M.close()
    if cwd and #applied_paths > 0 then
      M.reload_applied_buffers(cwd, applied_paths, preview_files)
    end
    return
  end
  local cand = pick_candidate(task, sess.run_id)
  if not cand or cand.status == "rejected" then
    M.close()
    return
  end
  sess.run_id = cand.runId

  local files = cand.files or {}
  if cand.status == "review" and #files > 0 then
    sess.last_files = files
    sess.last_files_run_id = cand.runId
  end
  if #files == 0 then
    local cached = (sess.last_files_run_id == cand.runId) and sess.last_files or nil
    if should_focus and cached and #cached > 0 then
      files = cached
    else
      local empty_sig = session_signature(task, cand, nil)
      sess.last_sig = empty_sig
      -- The diff panes keep the last submission while this candidate works; the panel must not list
      -- another candidate's files next to it.
      panel.render(sess.panel, cached or {}, sess.file_idx)
      -- Candidate is running/revising right now; keep right buffer waiting for next submission without stealing focus.
      if sess.right_win and vim.api.nvim_win_is_valid(sess.right_win) then
        pcall(
          vim.api.nvim_set_option_value,
          "winbar",
          string.format(" %%#WardenRunning#%s — %s%%* │ q:Close", cand.label:gsub("%%", "%%%%"), cand.statusLabel:gsub("%%", "%%%%")),
          { win = sess.right_win }
        )
      end
      render_comment_extmarks()
      return
    end
  end

  -- Clear sent comment placeholders once a revised submission is live.
  if cand.status == "review" and #sess.sent_comments > 0 then
    local kept = {}
    for _, c in ipairs(sess.sent_comments) do
      if c.run_id ~= cand.runId then
        table.insert(kept, c)
      end
    end
    sess.sent_comments = kept
  end

  -- No file chosen yet, or a revision dropped the chosen one: start at the panel's first row.
  local order = panel.order(files)
  local chosen
  if sess.file_path then
    for idx, f in ipairs(files) do
      if f.path == sess.file_path then
        chosen = idx
        break
      end
    end
  elseif sess.file_idx and files[sess.file_idx] then
    chosen = sess.file_idx
  end
  sess.file_idx = chosen or order[1] or 1
  local file = files[sess.file_idx]
  sess.file_path = file.path
  local file_pos = index_of(order, sess.file_idx) or sess.file_idx
  -- Drawn before the unchanged-signature return below: another file of the submission may have
  -- changed while the one on screen did not.
  panel.render(sess.panel, files, sess.file_idx)

  local sig = session_signature(task, cand, file)
  if not should_focus and sess.last_sig == sig then
    -- Another task finished or updated in the background; leave this review tabpage and cursor untouched.
    return
  end
  sess.last_sig = sig

  local ft = vim.filetype.match({ filename = file.path }) or ""
  local saved_left_view, saved_right_view
  if not should_focus then
    if sess.left_win and vim.api.nvim_win_is_valid(sess.left_win) then
      vim.api.nvim_win_call(sess.left_win, function()
        saved_left_view = vim.fn.winsaveview()
      end)
    end
    if sess.right_win and vim.api.nvim_win_is_valid(sess.right_win) then
      vim.api.nvim_win_call(sess.right_win, function()
        saved_right_view = vim.fn.winsaveview()
      end)
    end
  end

  if should_focus then
    vim.api.nvim_set_current_tabpage(sess.tabpage)
  end

  -- Clean previous real-buffer mappings if switching files
  if sess.left_buf and not sess.left_is_scratch then
    clear_real_buffer_Cleanup(sess.left_buf)
  end

  if sess.left_win and vim.api.nvim_win_is_valid(sess.left_win) then
    vim.api.nvim_win_call(sess.left_win, function()
      vim.cmd("diffoff")
    end)
  end
  if sess.right_win and vim.api.nvim_win_is_valid(sess.right_win) then
    vim.api.nvim_win_call(sess.right_win, function()
      vim.cmd("diffoff")
    end)
  end

  -- Prepare left buffer (real file or empty base scratch buffer for new files)
  local left_buf
  local left_is_scratch = false
  if file.create then
    left_is_scratch = true
    left_buf = vim.api.nvim_create_buf(false, true)
    vim.bo[left_buf].buftype = "nofile"
    vim.bo[left_buf].bufhidden = "wipe"
    vim.bo[left_buf].swapfile = false
    if ft ~= "" then
      vim.bo[left_buf].filetype = ft
    end
    vim.api.nvim_buf_set_lines(left_buf, 0, -1, false, {})
    vim.bo[left_buf].modifiable = false
  else
    local abs = file.absolute or (rpc.state.cwd .. "/" .. file.path)
    left_buf = vim.fn.bufadd(abs)
    vim.fn.bufload(left_buf)
    if vim.api.nvim_buf_is_loaded(left_buf) and not vim.bo[left_buf].modified then
      pcall(vim.api.nvim_buf_call, left_buf, function()
        vim.cmd("silent! edit!")
      end)
    end
  end

  -- Prepare right proposed read-only snapshot buffer
  local right_buf = sess.right_buf
  if not right_buf or not vim.api.nvim_buf_is_valid(right_buf) then
    right_buf = vim.api.nvim_create_buf(false, true)
    vim.bo[right_buf].buftype = "nofile"
    vim.bo[right_buf].bufhidden = "wipe"
    vim.bo[right_buf].swapfile = false
  end
  vim.bo[right_buf].modifiable = true
  vim.api.nvim_buf_set_lines(right_buf, 0, -1, false, text_to_lines(file.proposed or ""))
  vim.bo[right_buf].modifiable = false
  if ft ~= "" then
    vim.bo[right_buf].filetype = ft
  end
  pcall(vim.api.nvim_buf_set_name, right_buf, string.format("warden://proposed/%s/%s/%s", task.id:sub(1, 8), cand.runId, file.path))

  vim.api.nvim_win_set_buf(sess.left_win, left_buf)
  vim.api.nvim_win_set_buf(sess.right_win, right_buf)

  if sess.left_is_scratch and sess.left_buf and sess.left_buf ~= left_buf and vim.api.nvim_buf_is_valid(sess.left_buf) then
    pcall(vim.api.nvim_buf_delete, sess.left_buf, { force = true })
  end

  sess.left_buf = left_buf
  sess.left_is_scratch = left_is_scratch
  sess.right_buf = right_buf

  attach_review_keymaps(left_buf)
  attach_review_keymaps(right_buf)

  vim.api.nvim_win_call(sess.left_win, function()
    vim.cmd("diffthis")
  end)
  vim.api.nvim_win_call(sess.right_win, function()
    vim.cmd("diffthis")
    vim.cmd("diffupdate")
  end)

  update_winbars(task, cand, file, file_pos, #files)
  render_comment_extmarks()
  if should_focus then
    -- Selecting an entry in the panel shows its diff and leaves the cursor in the panel.
    local stay = opts.stay_in_panel and panel.is_open(sess.panel)
    vim.api.nvim_set_current_win(stay and sess.panel.win or sess.right_win)
  else
    if saved_left_view and sess.left_win and vim.api.nvim_win_is_valid(sess.left_win) then
      vim.api.nvim_win_call(sess.left_win, function()
        pcall(vim.fn.winrestview, saved_left_view)
      end)
    end
    if saved_right_view and sess.right_win and vim.api.nvim_win_is_valid(sess.right_win) then
      vim.api.nvim_win_call(sess.right_win, function()
        pcall(vim.fn.winrestview, saved_right_view)
      end)
    end
  end
end

M.render_active = render_session

function M.step_file(delta)
  local sess = M.session
  if not sess or not rpc.state then
    return
  end
  local task = find_task(rpc.state, sess.task_id)
  local cand = task and pick_candidate(task, sess.run_id) or nil
  local files = cand and (cand.files or {}) or {}
  if #files == 0 and cand and sess.last_files_run_id == cand.runId then
    files = sess.last_files or {}
  end
  if #files <= 1 then
    return
  end
  local order = panel.order(files)
  local pos = index_of(order, sess.file_idx) or 1
  sess.file_idx = order[((pos - 1 + delta) % #order) + 1]
  sess.file_path = files[sess.file_idx].path
  sess.last_sig = nil
  render_session({ focus = true, stay_in_panel = vim.api.nvim_get_current_win() == sess.panel.win })
end

local function session_files()
  local sess = M.session
  if not sess or not rpc.state then
    return {}
  end
  local task = find_task(rpc.state, sess.task_id)
  local cand = task and pick_candidate(task, sess.run_id) or nil
  local files = cand and (cand.files or {}) or {}
  if #files == 0 and cand and sess.last_files_run_id == cand.runId then
    files = sess.last_files or {}
  end
  return files
end

--- Show the diff of one changed file, chosen in the file panel.
function M.select_file(file_idx)
  local sess = M.session
  local files = session_files()
  if not sess or not files[file_idx] then
    return
  end
  sess.file_idx = file_idx
  sess.file_path = files[file_idx].path
  sess.last_sig = nil
  render_session({ focus = true, stay_in_panel = true })
end

local function open_panel()
  local sess = M.session
  panel.open(sess.panel, {
    hidden = function()
      -- Deferred: the window also closes when the whole review goes away, which hides nothing.
      vim.schedule(function()
        if M.session == sess and M.is_open() and vim.api.nvim_win_is_valid(sess.left_win) and vim.api.nvim_win_is_valid(sess.right_win) then
          panel.prefs.visible = false
          sess.panel.forced = false
        end
      end)
    end,
    select = M.select_file,
    step_file = M.step_file,
    step_candidate = M.step_candidate,
    toggle_listing = M.toggle_listing,
    focus_panel = M.focus_panel,
    toggle_panel = M.toggle_panel,
    accept = M.accept_current,
    reject = M.reject_current,
    close = M.close,
  })
  panel.render(sess.panel, session_files(), sess.file_idx)
end

-- Keep the layout usable at the terminal's width. Must run with the review tabpage current.
-- The panel shows when the user wants it and there is room, or when the user asked for it in a
-- narrow terminal; either way the two diff panes end up equally wide.
local function fit_layout()
  local sess = M.session
  if not sess or vim.api.nvim_get_current_tabpage() ~= sess.tabpage then
    return
  end
  sess.fit_columns = vim.o.columns
  local roomy = vim.o.columns >= panel.MIN_COLUMNS
  if panel.is_open(sess.panel) then
    if not roomy and not sess.panel.forced then
      local in_panel = vim.api.nvim_get_current_win() == sess.panel.win
      panel.close(sess.panel)
      if in_panel and vim.api.nvim_win_is_valid(sess.right_win) then
        vim.api.nvim_set_current_win(sess.right_win)
      end
    end
  elseif roomy and panel.prefs.visible then
    open_panel()
  end
  vim.cmd("wincmd =")
end

--- Show or hide the file panel of the review tabpage.
function M.toggle_panel()
  local sess = M.session
  if not M.is_open() or vim.api.nvim_get_current_tabpage() ~= sess.tabpage then
    return
  end
  if panel.is_open(sess.panel) then
    local in_panel = vim.api.nvim_get_current_win() == sess.panel.win
    panel.close(sess.panel)
    panel.prefs.visible = false
    sess.panel.forced = false
    if in_panel and vim.api.nvim_win_is_valid(sess.right_win) then
      vim.api.nvim_set_current_win(sess.right_win)
    end
    vim.cmd("wincmd =")
  else
    panel.prefs.visible = true
    sess.panel.forced = true
    open_panel()
  end
end

--- Move the cursor to the file panel, opening it when hidden.
function M.focus_panel()
  local sess = M.session
  if not M.is_open() or vim.api.nvim_get_current_tabpage() ~= sess.tabpage then
    return
  end
  if not panel.is_open(sess.panel) then
    panel.prefs.visible = true
    sess.panel.forced = true
    open_panel()
  end
  vim.api.nvim_set_current_win(sess.panel.win)
end

--- Switch the file panel between a directory tree and a flat list.
function M.toggle_listing()
  local sess = M.session
  if not M.is_open() then
    return
  end
  panel.prefs.listing = panel.prefs.listing == "tree" and "list" or "tree"
  -- Redraws the panel, and the winbar whose file position follows the panel's order.
  sess.last_sig = nil
  render_session({ focus = false })
end

function M.step_candidate(delta)
  local sess = M.session
  if not sess or not rpc.state then
    return
  end
  local task = find_task(rpc.state, sess.task_id)
  if not task or #(task.candidates or {}) <= 1 then
    return
  end
  local _, idx = pick_candidate(task, sess.run_id)
  local next_idx = ((idx - 1 + delta) % #task.candidates) + 1
  sess.run_id = task.candidates[next_idx].runId
  sess.file_idx = nil
  sess.file_path = nil
  sess.last_sig = nil
  render_session({ focus = true, stay_in_panel = vim.api.nvim_get_current_win() == sess.panel.win })
end

function M.open(task_id, run_id)
  rpc.ensure_started(function(err)
    if err then
      vim.notify("Warden: " .. err, vim.log.levels.ERROR)
      return
    end
    local task = find_task(rpc.state, task_id)
    if not task then
      vim.notify("Warden: no submission is waiting for review.", vim.log.levels.INFO)
      return
    end
    local cand = pick_candidate(task, run_id)
    if not cand or #(cand.files or {}) == 0 then
      vim.notify("Warden: selected candidate has no proposed file changes to diff yet.", vim.log.levels.INFO)
      return
    end

    if not M.is_open() and M.session ~= nil then
      M.close()
    end

    if M.is_open() then
      M.session.task_id = task.id
      M.session.run_id = cand.runId
      M.session.file_idx = nil
      M.session.file_path = nil
      M.session.last_sig = nil
      render_session({ focus = true })
      return
    end

    local origin_tab = vim.api.nvim_get_current_tabpage()
    vim.cmd("tabnew")
    local tabpage = vim.api.nvim_get_current_tabpage()
    local left_win = vim.api.nvim_get_current_win()
    vim.cmd("rightbelow vsplit")
    local right_win = vim.api.nvim_get_current_win()

    M.session = {
      tabpage = tabpage,
      origin_tab = origin_tab,
      task_id = task.id,
      run_id = cand.runId,
      file_idx = nil,
      left_win = left_win,
      right_win = right_win,
      sent_comments = {},
      last_sig = nil,
      panel = {},
    }
    fit_layout()
    local group = vim.api.nvim_create_augroup("WardenReviewDiff", { clear = true })
    vim.api.nvim_create_autocmd({ "TabClosed", "WinClosed" }, {
      group = group,
      callback = function()
        vim.schedule(function()
          local current = M.session
          if not current then
            return
          end
          -- The review is its two diff panes. Without the second check, the file panel would keep
          -- the tabpage alive after the user quit a pane, with every key failing on a dead window.
          if not M.is_open() or not vim.api.nvim_win_is_valid(current.left_win) or not vim.api.nvim_win_is_valid(current.right_win) then
            M.close()
          end
        end)
      end,
    })
    -- A shrinking terminal takes its columns from the rightmost window, and the fixed-width panel
    -- gives none: without this the proposed pane collapses to a sliver.
    vim.api.nvim_create_autocmd("VimResized", {
      group = group,
      callback = fit_layout,
    })
    -- A resize that happened while another tabpage was current is handled on the way back. Coming
    -- back at the same width changes nothing, so pane widths the user set by hand are kept.
    vim.api.nvim_create_autocmd("TabEnter", {
      group = group,
      callback = function()
        if M.session and M.session.fit_columns ~= vim.o.columns then
          fit_layout()
        end
      end,
    })
    render_session({ focus = true })
  end)
end

local seen_applied_tasks = nil

rpc.on_state(function(state)
  if state and state.tasks then
    if seen_applied_tasks == nil then
      seen_applied_tasks = {}
      for _, t in ipairs(state.tasks) do
        if t.taskStatus == "applied" then
          seen_applied_tasks[t.id] = true
        end
      end
    else
      local newly_applied = false
      for _, t in ipairs(state.tasks) do
        if t.taskStatus == "applied" and not seen_applied_tasks[t.id] then
          seen_applied_tasks[t.id] = true
          newly_applied = true
        end
      end
      if newly_applied then
        pcall(vim.cmd, "checktime")
      end
    end
  end
  if M.is_open() then
    render_session({ focus = false })
  end
end)

return M
