local config = require("warden.config")
local diff = require("warden.diff")
local rpc = require("warden.rpc")

local M = {
  list_buf = nil,
  list_win = nil,
  preview_buf = nil,
  preview_win = nil,
  active_tab = "active", -- "active" | "review" | "applied" | "branches"
  selected_task_id = nil,
  selected_run_by_task = {},
  pinned_review_run_by_task = {},
  last_preview_key = nil,
  line_items = {}, -- lnum -> { task_id, run_id }
  updating_cursor = false,
  ns = vim.api.nvim_create_namespace("warden_cockpit"),
}

function M.is_open()
  return M.list_win ~= nil and vim.api.nvim_win_is_valid(M.list_win) and M.preview_win ~= nil and vim.api.nvim_win_is_valid(M.preview_win)
end

local function visible_tasks(state, tab)
  local list = {}
  for _, task in ipairs((state and state.tasks) or {}) do
    if tab == "active" and task.onCurrentBranch and task.taskStatus == "open" then
      table.insert(list, task)
    elseif tab == "review" and task.onCurrentBranch and task.status == "review" then
      table.insert(list, task)
    elseif tab == "applied" and task.onCurrentBranch and task.taskStatus == "applied" then
      table.insert(list, task)
    elseif tab == "branches" and not task.onCurrentBranch then
      table.insert(list, task)
    end
  end
  return list
end

local function active_candidate_for(task)
  local cands = task.candidates or {}
  if #cands == 0 then
    return nil
  end
  local chosen = M.selected_run_by_task[task.id]
  if chosen then
    for _, c in ipairs(cands) do
      if c.runId == chosen and c.status ~= "rejected" then
        return c
      end
    end
    M.selected_run_by_task[task.id] = nil
  end
  local pinned = M.pinned_review_run_by_task[task.id]
  if pinned then
    for _, c in ipairs(cands) do
      if c.runId == pinned and c.status == "review" then
        return c
      end
    end
    M.pinned_review_run_by_task[task.id] = nil
  end
  for _, c in ipairs(cands) do
    if c.status == "review" then
      M.pinned_review_run_by_task[task.id] = c.runId
      return c
    end
  end
  for _, c in ipairs(cands) do
    if c.status == "running" then
      return c
    end
  end
  return cands[1]
end

local function status_badge(status)
  if status == "review" then
    return "*", "WardenReady"
  elseif status == "running" or status == "stopping" then
    return "~", "WardenRunning"
  elseif status == "failed" or status == "no_submission" then
    return "!", "WardenError"
  elseif status == "applied" then
    return "+", "WardenReady"
  else
    return "-", "WardenMuted"
  end
end

local function build_file_tree_lines(files)
  local root = { dirs = {}, dir_map = {}, files = {} }
  for _, f in ipairs(files) do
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
      table.insert(cur.files, { name = fname, create = f.create })
    end
  end

  local function sort_by_name(list)
    table.sort(list, function(a, b)
      local la, lb = a.name:lower(), b.name:lower()
      if la ~= lb then
        return la < lb
      end
      return a.name < b.name
    end)
  end

  local out = {}
  local function emit_dir(node, prefix)
    sort_by_name(node.dirs)
    sort_by_name(node.files)
    local entries = {}
    for _, d in ipairs(node.dirs) do
      local cname = d.name
      local cur = d
      while #cur.files == 0 and #cur.dirs == 1 do
        local sub = cur.dirs[1]
        cname = cname .. "/" .. sub.name
        cur = sub
      end
      table.insert(entries, { kind = "dir", label = cname .. "/", dir = cur })
    end
    for _, f in ipairs(node.files) do
      table.insert(entries, { kind = "file", name = f.name, tag = f.create and "[New]" or "[Mod]" })
    end
    for idx, entry in ipairs(entries) do
      local is_last = idx == #entries
      local branch = is_last and "└─ " or "├─ "
      if entry.kind == "dir" then
        table.insert(out, prefix .. branch .. entry.label)
        emit_dir(entry.dir, prefix .. (is_last and "   " or "│  "))
      else
        table.insert(out, string.format("%s%s%s %s", prefix, branch, entry.name, entry.tag))
      end
    end
  end

  emit_dir(root, "  ")
  return out
end

local function render_preview(task, cand)
  if not M.preview_buf or not vim.api.nvim_buf_is_valid(M.preview_buf) then
    return
  end
  local lines = {}
  if not task then
    lines = {
      "# Warden Cockpit",
      "",
      "No tasks in this view.",
      "Press `n` (or `<leader>wn`) to start a new task, or `<leader>wt` on a TODO/FIXME comment.",
    }
  else
    local target = cand or task
    local header = task.multi and cand and string.format("# %s  [%s · %s]", task.title, cand.label, cand.agentLabel)
      or string.format("# %s  (%s)", task.title, task.channelLabel)
    table.insert(lines, header)
    local branch_str = task.branch and ("branch: " .. task.branch) or "no git branch"
    table.insert(lines, string.format("Status: %s  │  %s", target.statusLabel, branch_str))
    if cand and cand.promptNote and cand.promptNote ~= "" then
      table.insert(lines, string.format('Slot Prompt: "%s"', cand.promptNote:gsub("\r?\n", " ")))
    end
    if target.summary and target.summary ~= "" then
      table.insert(lines, "")
      for _, sline in ipairs(vim.split(target.summary, "\n", { plain = true })) do
        table.insert(lines, sline)
      end
    end
    for _, notice in ipairs(target.notices or {}) do
      table.insert(lines, "! " .. notice)
    end
    local files = target.files or {}
    if #files > 0 then
      table.insert(lines, "")
      table.insert(lines, string.format("Changed files (%d):", #files))
      for _, tline in ipairs(build_file_tree_lines(files)) do
        table.insert(lines, tline)
      end
      for _, f in ipairs(files) do
        table.insert(lines, "")
        for _, dline in ipairs(vim.split(f.unifiedDiff or "", "\n", { plain = true })) do
          table.insert(lines, dline)
        end
      end
    end
  end

  local next_preview_key = task and (task.id .. ":" .. tostring(cand and cand.runId or "")) or ""
  local saved_view
  if next_preview_key == M.last_preview_key and M.preview_win and vim.api.nvim_win_is_valid(M.preview_win) then
    vim.api.nvim_win_call(M.preview_win, function()
      saved_view = vim.fn.winsaveview()
    end)
  end
  M.last_preview_key = next_preview_key

  vim.bo[M.preview_buf].modifiable = true
  vim.api.nvim_buf_set_lines(M.preview_buf, 0, -1, false, lines)
  vim.bo[M.preview_buf].modifiable = false

  if saved_view and M.preview_win and vim.api.nvim_win_is_valid(M.preview_win) then
    vim.api.nvim_win_call(M.preview_win, function()
      pcall(vim.fn.winrestview, saved_view)
    end)
  end
end

function M.render()
  if not M.is_open() then
    return
  end
  local state = rpc.state
  local counts = (state and state.counts) or { active = 0, review = 0, applied = 0, branches = 0 }
  local multi_on = state and state.multiRunEnabled and (state.multiRunCount or 0) > 0
  local multi_tag = multi_on and string.format("Multi-Run: %dx ON (M)", state.multiRunCount)
    or ((state and (state.multiRunCount or 0) > 0) and string.format("Multi-Run: OFF/%dx (M)", state.multiRunCount) or "Single-Run (M)")
  local branch_tag = (state and state.branch) and ("on " .. state.branch) or "workspace"

  pcall(vim.api.nvim_win_set_config, M.list_win, {
    title = string.format(" Warden Cockpit (%s) ", branch_tag),
    title_pos = "left",
    footer = " j/k:Move  1-4:View  Tab:Cand  n:New  M:Multi ",
    footer_pos = "left",
  })
  pcall(vim.api.nvim_win_set_config, M.preview_win, {
    title = string.format(" %s ", multi_tag),
    title_pos = "right",
    footer = " <CR>:Diff+Comment  a:Accept  r:Reject  x:Stop  d:Del  q:Hide ",
    footer_pos = "right",
  })

  local tabs = {
    { id = "active", label = string.format("1:Active(%d)", counts.active or 0) },
    { id = "review", label = string.format("2:Review(%d)", counts.review or 0) },
    { id = "applied", label = string.format("3:Applied(%d)", counts.applied or 0) },
    { id = "branches", label = string.format("4:Branches(%d)", counts.branches or 0) },
  }
  local tab_bar_parts = {}
  for _, t in ipairs(tabs) do
    if t.id == M.active_tab then
      table.insert(tab_bar_parts, "[" .. t.label .. "]")
    else
      table.insert(tab_bar_parts, " " .. t.label .. " ")
    end
  end

  local lines = {
    table.concat(tab_bar_parts, " "),
    string.rep("─", 42),
  }
  local highlights = {}
  M.line_items = {}

  local tasks = visible_tasks(state, M.active_tab)
  if #tasks == 0 then
    table.insert(lines, "  (empty)")
    table.insert(highlights, { row = 2, hl = "WardenMuted" })
    M.selected_task_id = nil
  else
    local found_selected = false
    for _, t in ipairs(tasks) do
      if t.id == M.selected_task_id then
        found_selected = true
        break
      end
    end
    if not found_selected then
      M.selected_task_id = tasks[1].id
    end
  end

  local target_cursor_line = 3
  local selected_task, selected_cand

  for _, task in ipairs(tasks) do
    local icon, hl = status_badge(task.status)
    local is_sel = task.id == M.selected_task_id
    local ratio = ""
    if task.multi then
      local ready_n = 0
      for _, c in ipairs(task.candidates or {}) do
        if c.status == "review" then
          ready_n = ready_n + 1
        end
      end
      ratio = string.format(" (%d/%d)", ready_n, #(task.candidates or {}))
    elseif not task.onCurrentBranch and task.branch then
      ratio = string.format(" [%s]", task.branch)
    end

    local prefix = is_sel and "> " or "  "
    table.insert(lines, string.format("%s%s %s%s", prefix, icon, task.title, ratio))
    local lnum = #lines
    local cand = active_candidate_for(task)
    M.line_items[lnum] = { task_id = task.id, run_id = cand and cand.runId or nil }
    table.insert(highlights, { row = lnum - 1, hl = hl })
    if is_sel then
      target_cursor_line = lnum
      selected_task = task
      selected_cand = cand
    end

    if is_sel and task.multi and #(task.candidates or {}) > 0 then
      for idx, c in ipairs(task.candidates) do
        local c_icon, c_hl = status_badge(c.status)
        local c_sel = selected_cand and c.runId == selected_cand.runId
        local mark = c_sel and "  * " or "    "
        table.insert(lines, string.format("%s[%d:%s %s] %s", mark, idx, c.label, c_icon, c.statusLabel))
        local clnum = #lines
        M.line_items[clnum] = { task_id = task.id, run_id = c.runId, is_cand_row = true }
        table.insert(highlights, { row = clnum - 1, hl = c_sel and "WardenAccent" or c_hl })
      end
    end
  end

  M.updating_cursor = true
  vim.bo[M.list_buf].modifiable = true
  vim.api.nvim_buf_set_lines(M.list_buf, 0, -1, false, lines)
  vim.bo[M.list_buf].modifiable = false

  vim.api.nvim_buf_clear_namespace(M.list_buf, M.ns, 0, -1)
  table.insert(highlights, { row = 0, hl = "WardenAccent" })
  table.insert(highlights, { row = 1, hl = "WardenMuted" })
  for _, h in ipairs(highlights) do
    pcall(vim.api.nvim_buf_add_highlight, M.list_buf, M.ns, h.hl, h.row, 0, -1)
  end

  if vim.api.nvim_win_is_valid(M.list_win) then
    local max_line = vim.api.nvim_buf_line_count(M.list_buf)
    pcall(vim.api.nvim_win_set_cursor, M.list_win, { math.min(target_cursor_line, max_line), 0 })
  end
  M.updating_cursor = false

  render_preview(selected_task, selected_cand)
end

local function current_selection()
  if not rpc.state or not M.selected_task_id then
    return nil, nil
  end
  for _, t in ipairs(rpc.state.tasks or {}) do
    if t.id == M.selected_task_id then
      return t, active_candidate_for(t)
    end
  end
  return nil, nil
end

function M.close()
  if M.list_win and vim.api.nvim_win_is_valid(M.list_win) then
    pcall(vim.api.nvim_win_close, M.list_win, true)
  end
  if M.preview_win and vim.api.nvim_win_is_valid(M.preview_win) then
    pcall(vim.api.nvim_win_close, M.preview_win, true)
  end
  M.list_win = nil
  M.preview_win = nil
end

function M.open_new_task_prompt(force_multi)
  rpc.ensure_started(function(start_err)
    if start_err then
      vim.notify("Warden: " .. start_err, vim.log.levels.ERROR)
      return
    end
    local use_multi = force_multi
    if use_multi == nil then
      use_multi = rpc.state and rpc.state.multiRunEnabled or false
    end

    local function prompt_titles()
      local s = rpc.state
      local branch = (s and s.branch) and (" on " .. s.branch) or ""
      local count = (s and s.multiRunCount) or 0
      local badge = (use_multi and count > 0) and string.format(" [Multi-Run %dx ON]", count) or ""
      return "New Warden Task" .. branch .. badge, "<CR>:Start  <C-j>:Newline  <M-m>:Toggle Multi-Run  <Esc>:Cancel"
    end

    local title, footer = prompt_titles()
    diff.open_mini_input({
      history = "task",
      title = title,
      footer = footer,
      on_open = function(buf, win)
        local toggle = function()
          rpc.request("toggleMultiRun", {}, function(err, res)
            if err then
              vim.notify("Warden: " .. err, vim.log.levels.WARN)
              return
            end
            use_multi = res and res.multiRunEnabled or false
            if vim.api.nvim_win_is_valid(win) then
              local nt, nf = prompt_titles()
              pcall(vim.api.nvim_win_set_config, win, {
                title = " " .. nt .. " ",
                title_pos = "left",
                footer = " " .. nf .. " ",
                footer_pos = "right",
              })
            end
          end)
        end
        vim.keymap.set("i", "<M-m>", toggle, { buffer = buf, nowait = true, silent = true })
        vim.keymap.set("n", "M", toggle, { buffer = buf, nowait = true, silent = true })
      end,
    }, function(prompt)
      if prompt == "" then
        return
      end
      rpc.request("createTask", { prompt = prompt, multi = use_multi }, function(err, res)
        if err then
          vim.notify("Warden: " .. err, vim.log.levels.ERROR)
          return
        end
        if res and res.taskId then
          M.selected_task_id = res.taskId
          M.active_tab = "active"
          local suffix = res.multi and " (Multi-Run)" or ""
          vim.notify("Warden: started task — " .. (res.title or prompt) .. suffix, vim.log.levels.INFO)
        end
      end)
    end)
  end)
end

local function compute_geometry()
  local cols = vim.o.columns
  local lines = vim.o.lines - vim.o.cmdheight
  local total_w = math.max(64, math.min(cols - 4, math.floor(cols * (config.options.float.width or 0.86))))
  local total_h = math.max(14, math.min(lines - 4, math.floor(lines * (config.options.float.height or 0.78))))
  local left_w = math.max(26, math.floor(total_w * 0.37))
  local right_w = math.max(32, total_w - left_w - 3)
  local row = math.max(1, math.floor((lines - total_h) / 2))
  local left_col = math.max(1, math.floor((cols - (left_w + right_w + 3)) / 2))
  local right_col = left_col + left_w + 3
  return {
    height = total_h,
    row = row,
    left_w = left_w,
    left_col = left_col,
    right_w = right_w,
    right_col = right_col,
  }
end

function M.open()
  if M.is_open() then
    vim.api.nvim_set_current_win(M.list_win)
    M.render()
    return
  end

  rpc.ensure_started(function(err)
    if err then
      vim.notify("Warden: " .. err, vim.log.levels.ERROR)
      return
    end

    local g = compute_geometry()
    local border = config.options.float.border or "rounded"

    M.list_buf = vim.api.nvim_create_buf(false, true)
    vim.bo[M.list_buf].buftype = "nofile"
    vim.bo[M.list_buf].bufhidden = "wipe"
    vim.bo[M.list_buf].swapfile = false
    vim.bo[M.list_buf].modifiable = false

    M.preview_buf = vim.api.nvim_create_buf(false, true)
    vim.bo[M.preview_buf].buftype = "nofile"
    vim.bo[M.preview_buf].bufhidden = "wipe"
    vim.bo[M.preview_buf].swapfile = false
    vim.bo[M.preview_buf].filetype = "diff"
    vim.bo[M.preview_buf].modifiable = false

    M.preview_win = vim.api.nvim_open_win(M.preview_buf, false, {
      relative = "editor",
      style = "minimal",
      border = border,
      row = g.row,
      col = g.right_col,
      width = g.right_w,
      height = g.height,
      zindex = 60,
    })
    vim.wo[M.preview_win].wrap = false

    M.list_win = vim.api.nvim_open_win(M.list_buf, true, {
      relative = "editor",
      style = "minimal",
      border = border,
      row = g.row,
      col = g.left_col,
      width = g.left_w,
      height = g.height,
      zindex = 61,
    })
    vim.wo[M.list_win].cursorline = true
    vim.wo[M.list_win].wrap = false

    local function bind(lhs, rhs)
      vim.keymap.set("n", lhs, rhs, { buffer = M.list_buf, nowait = true, silent = true })
      vim.keymap.set("n", lhs, rhs, { buffer = M.preview_buf, nowait = true, silent = true })
    end

    bind("q", M.close)
    bind("<Esc>", M.close)

    for idx, tab_name in ipairs({ "active", "review", "applied", "branches" }) do
      bind(tostring(idx), function()
        M.active_tab = tab_name
        M.render()
      end)
    end

    local cycle_cand = function(delta)
      local task, cand = current_selection()
      if not task or not task.multi or #(task.candidates or {}) <= 1 then
        return
      end
      local cur_idx = 1
      for idx, c in ipairs(task.candidates) do
        if cand and c.runId == cand.runId then
          cur_idx = idx
          break
        end
      end
      local next_idx = ((cur_idx - 1 + delta) % #task.candidates) + 1
      M.selected_run_by_task[task.id] = task.candidates[next_idx].runId
      M.render()
    end

    bind("<Tab>", function()
      cycle_cand(1)
    end)
    bind("<S-Tab>", function()
      cycle_cand(-1)
    end)
    bind("]a", function()
      cycle_cand(1)
    end)
    bind("[a", function()
      cycle_cand(-1)
    end)

    bind("n", function()
      M.open_new_task_prompt()
    end)

    bind("M", function()
      rpc.request("toggleMultiRun", {}, function(t_err, res)
        if t_err then
          vim.notify("Warden: " .. t_err, vim.log.levels.WARN)
          return
        end
        local on = res and res.multiRunEnabled
        vim.notify(string.format("Warden: Multi-Run %s", on and string.format("ON (%dx)", res.multiRunCount) or "OFF"), vim.log.levels.INFO)
        M.render()
      end)
    end)

    bind("<CR>", function()
      local task, cand = current_selection()
      if not task then
        return
      end
      if not task.onCurrentBranch then
        vim.notify(string.format("Warden: task belongs to branch %s. Press `b` to move it here first.", tostring(task.branch)), vim.log.levels.WARN)
        return
      end
      local target_files = (cand and cand.files) or task.files or {}
      if #target_files == 0 then
        vim.notify("Warden: no proposed file changes ready to diff yet.", vim.log.levels.INFO)
        return
      end
      local tid = task.id
      local rid = cand and cand.runId or nil
      M.close()
      diff.open(tid, rid, 1)
    end)

    bind("a", function()
      local task, cand = current_selection()
      if not task then
        return
      end
      local target = cand or task
      if target.status ~= "review" then
        vim.notify("Warden: selected item has no waiting submission to accept.", vim.log.levels.WARN)
        return
      end
      local dirty = diff.dirty_target_buffers(rpc.state.cwd, target.files)
      if #dirty > 0 then
        vim.notify("Warden: save or revert " .. table.concat(dirty, ", ") .. " before accepting.", vim.log.levels.ERROR)
        return
      end
      rpc.request("acceptEdits", { taskId = task.id, runId = cand and cand.runId or nil }, function(a_err, res)
        if a_err then
          vim.notify("Warden: " .. a_err, vim.log.levels.ERROR)
          return
        end
        if res and res.applied then
          diff.reload_applied_buffers(rpc.state.cwd, res.files, target.files)
          vim.notify(string.format("Warden: applied %s (%d file(s) written).", (cand and cand.label) or task.title, #(res.files or {})), vim.log.levels.INFO)
        elseif res and res.stale then
          vim.notify("Warden: edits no longer matched files on disk; agent was asked to repair.", vim.log.levels.WARN)
        end
      end)
    end)

    bind("r", function()
      local task, cand = current_selection()
      if not task then
        return
      end
      local target = cand or task
      if target.status ~= "review" then
        vim.notify("Warden: selected item has no waiting submission to reject.", vim.log.levels.WARN)
        return
      end
      local rejected_run = cand and cand.runId or nil
      M.selected_run_by_task[task.id] = nil
      M.pinned_review_run_by_task[task.id] = nil
      rpc.request("rejectEdits", {
        taskId = task.id,
        runId = rejected_run,
      }, function(r_err, res)
        if r_err then
          vim.notify("Warden: " .. r_err, vim.log.levels.ERROR)
        elseif res and res.taskDeleted then
          vim.notify("Warden: rejected and discarded task.", vim.log.levels.INFO)
        else
          vim.notify(string.format("Warden: rejected %s.", (cand and cand.label) or task.title), vim.log.levels.INFO)
        end
      end)
    end)

    bind("x", function()
      local task, cand = current_selection()
      if not task then
        return
      end
      if task.multi then
        if not cand or not cand.canStop then
          vim.notify("Warden: selected candidate is not running.", vim.log.levels.INFO)
          return
        end
        rpc.request("stopTask", { taskId = task.id, runId = cand.runId })
        return
      end
      if not task.canStop then
        vim.notify("Warden: selected task is not running.", vim.log.levels.INFO)
        return
      end
      rpc.request("stopTask", { taskId = task.id })
    end)

    bind("X", function()
      local task = current_selection()
      if task then
        rpc.request("stopTask", { taskId = task.id })
      end
    end)

    bind("d", function()
      local task = current_selection()
      if not task then
        return
      end
      local choice = vim.fn.confirm(string.format('Delete task "%s"?', task.title), "&Delete\n&Cancel", 2)
      if choice == 1 then
        rpc.request("deleteTask", { taskId = task.id })
      end
    end)

    bind("R", function()
      local task = current_selection()
      if not task then
        return
      end
      vim.ui.input({ prompt = "Rename task: ", default = task.title }, function(new_title)
        if new_title and vim.trim(new_title) ~= "" and vim.trim(new_title) ~= task.title then
          rpc.request("renameTask", { taskId = task.id, title = vim.trim(new_title) })
        end
      end)
    end)

    bind("b", function()
      local task = current_selection()
      if task and not task.onCurrentBranch then
        rpc.request("moveTaskToBranch", { taskId = task.id }, function(m_err, res)
          if not m_err then
            M.active_tab = "active"
            vim.notify("Warden: moved task to " .. ((res and res.branch) or "current branch"), vim.log.levels.INFO)
          end
        end)
      end
    end)

    bind("<M-k>", function()
      local task = current_selection()
      if task then
        rpc.request("moveTask", { taskId = task.id, offset = -1 })
      end
    end)

    bind("<M-j>", function()
      local task = current_selection()
      if task then
        rpc.request("moveTask", { taskId = task.id, offset = 1 })
      end
    end)

    local scroll_preview = function(cmd)
      if M.preview_win and vim.api.nvim_win_is_valid(M.preview_win) then
        vim.api.nvim_win_call(M.preview_win, function()
          pcall(vim.cmd, "normal! " .. cmd)
        end)
      end
    end
    bind("<C-d>", function()
      scroll_preview("\x04")
    end)
    bind("<C-u>", function()
      scroll_preview("\x15")
    end)

    vim.api.nvim_create_autocmd("CursorMoved", {
      buffer = M.list_buf,
      callback = function()
        if M.updating_cursor or not M.is_open() then
          return
        end
        local lnum = vim.api.nvim_win_get_cursor(M.list_win)[1]
        local item = M.line_items[lnum]
        if not item then
          return
        end
        local changed = false
        if item.task_id ~= M.selected_task_id then
          M.selected_task_id = item.task_id
          changed = true
        end
        if item.is_cand_row and item.run_id and M.selected_run_by_task[item.task_id] ~= item.run_id then
          M.selected_run_by_task[item.task_id] = item.run_id
          changed = true
        end
        if changed then
          M.render()
        end
      end,
    })

    vim.api.nvim_create_autocmd("WinClosed", {
      buffer = M.list_buf,
      once = true,
      callback = function()
        vim.schedule(M.close)
      end,
    })

    M.render()
  end)
end

function M.toggle()
  if M.is_open() then
    M.close()
  else
    M.open()
  end
end

rpc.on_state(function()
  if M.is_open() then
    M.render()
  end
end)

rpc.suppress_review_notify = function()
  return M.is_open() or diff.is_open()
end

return M
