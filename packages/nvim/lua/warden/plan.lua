-- A d2 plan beside its picture: the user writes the plan in the left window and sees it drawn in the
-- right one. The one thing Warden does with it is start a task for the step under the cursor.

local config = require("warden.config")
local picture = require("warden.picture")
local rpc = require("warden.rpc")

local M = {
  -- { buf, file, win, view_buf, plan, step, drawing, again, starting }
  session = nil,
  ns = vim.api.nvim_create_namespace("warden_plan"),
}

local function is_win(win)
  return win ~= nil and vim.api.nvim_win_is_valid(win)
end

function M.is_open()
  return M.session ~= nil and is_win(M.session.win)
end

function M.is_plan(buf)
  return M.is_open() and M.session.buf == (buf == 0 and vim.api.nvim_get_current_buf() or buf)
end

function M.close()
  local s = M.session
  if not s then
    return
  end
  M.session = nil
  pcall(vim.api.nvim_del_augroup_by_name, "WardenPlan")
  if vim.api.nvim_buf_is_valid(s.buf) then
    vim.diagnostic.reset(M.ns, s.buf)
  end
  picture.clear()
  if is_win(s.win) then
    pcall(vim.api.nvim_win_close, s.win, true)
  end
  if vim.api.nvim_buf_is_valid(s.view_buf) then
    pcall(vim.api.nvim_buf_delete, s.view_buf, { force = true })
  end
end

--- The innermost step written at a line; steps and lines come from the saved plan.
local function step_at(plan, line)
  local found, size
  for _, step in ipairs((plan and plan.steps) or {}) do
    for _, range in ipairs(step.ranges) do
      if line >= range[1] and line <= range[2] and (not size or range[2] - range[1] < size) then
        found, size = step, range[2] - range[1]
      end
    end
  end
  return found
end

local function cursor_step()
  local s = M.session
  local win = vim.fn.bufwinid(s.buf)
  if win == -1 then
    return nil
  end
  return step_at(s.plan, vim.api.nvim_win_get_cursor(win)[1])
end

--- One line above the picture names the plan, or says what is wrong with it.
local function show_title()
  local s = M.session
  if M.is_open() then
    local text = (s.problem or s.file):gsub("\n.*", ""):gsub("%%", "%%%%")
    vim.wo[s.win].winbar = string.format("%%#%s# %s", s.problem and "WardenError" or "WardenMuted", text)
  end
end

local function set_lines(lines, marks, wrap)
  local s = M.session
  vim.wo[s.win].wrap = wrap or false
  vim.wo[s.win].linebreak = wrap or false
  vim.wo[s.win].breakindent = wrap or false
  vim.bo[s.view_buf].modifiable = true
  vim.api.nvim_buf_set_lines(s.view_buf, 0, -1, false, lines)
  vim.bo[s.view_buf].modifiable = false
  vim.api.nvim_buf_clear_namespace(s.view_buf, M.ns, 0, -1)
  for _, mark in ipairs(marks) do
    vim.api.nvim_buf_set_extmark(s.view_buf, M.ns, mark[1], 0, { end_col = #lines[mark[1] + 1], hl_group = mark[2] })
  end
end

--- Without a picture the right window lists the steps, in the words of `warden plan`.
local function show_list(reason)
  local s = M.session
  picture.clear()
  local lines, marks = {}, {}
  local current = cursor_step()
  local id_width, label_width = 0, 0
  for _, step in ipairs(s.plan.steps) do
    id_width = math.max(id_width, vim.fn.strdisplaywidth(step.id))
    label_width = math.max(label_width, vim.fn.strdisplaywidth(step.label))
  end
  local function pad(text, width)
    return text .. (" "):rep(width - vim.fn.strdisplaywidth(text))
  end
  for _, step in ipairs(s.plan.steps) do
    local order = #step.after > 0
    local line = string.format(
      "%s%s %s  %s%s",
      current == step and "> " or "  ",
      step.done and "+" or " ",
      pad(step.id, id_width),
      order and pad(step.label, label_width) or step.label,
      order and "  after " .. table.concat(step.after, ", ") or ""
    )
    table.insert(lines, line)
    if step.done then
      table.insert(marks, { #lines - 1, "WardenReady" })
    end
  end
  if #lines == 0 then
    table.insert(lines, "  This plan has no steps yet.")
  end
  table.insert(lines, "")
  for _, row in ipairs(vim.split(reason, "\n", { plain = true })) do
    table.insert(lines, "  " .. row)
    table.insert(marks, { #lines - 1, "WardenMuted" })
  end
  set_lines(lines, marks, true)
end

local draw

local function finish_drawing()
  local s = M.session
  s.drawing = false
  if s.again then
    s.again = false
    draw()
  end
end

--- Draws the saved plan with the step under the cursor marked. Requests never overlap: while one is
--- on its way, any number of cursor moves ask for only one more.
draw = function()
  local s = M.session
  if not M.is_open() or not s.plan then
    return
  end
  show_title()
  local reason = picture.unavailable()
  if reason then
    show_list(reason)
    return
  end
  if s.drawing then
    s.again = true
    return
  end
  s.drawing = true
  local step = cursor_step()
  local cols, rows = vim.api.nvim_win_get_width(s.win), vim.api.nvim_win_get_height(s.win)
  local cell_w, cell_h = picture.cell_size()
  rpc.request("drawPlan", {
    file = s.file,
    step = step and step.id or nil,
    dark = vim.o.background == "dark",
    width = math.floor(cols * cell_w),
    height = math.floor(rows * cell_h),
  }, function(err, res)
    if M.session ~= s or not M.is_open() then
      return
    end
    if err then
      -- A plan that D2 cannot read yet keeps its last picture; a missing program never had one.
      if s.has_picture and err:find("^D2 could not draw") then
        s.problem = err:gsub("^[^\n]-%. ", "")
        show_title()
      else
        s.has_picture = false
        show_list(err)
      end
    else
      s.problem, s.has_picture = nil, true
      local lines, hl, release = picture.show(res.png, res.width, res.height, cols, rows)
      local marks = {}
      for row = 0, #lines - 1 do
        table.insert(marks, { row, hl })
      end
      set_lines(lines, marks)
      show_title()
      vim.cmd("redraw")
      release()
    end
    finish_drawing()
  end)
end

--- Reads and draws the saved plan again.
local function refresh()
  local s = M.session
  if not M.is_open() then
    return
  end
  rpc.request("readPlan", { file = s.file }, function(err, plan)
    if M.session ~= s or not M.is_open() then
      return
    end
    if err then
      s.problem = err
      show_title()
      return
    end
    s.problem, s.plan = nil, plan
    local problems = {}
    local last = vim.api.nvim_buf_line_count(s.buf)
    for _, problem in ipairs(plan.problems) do
      table.insert(problems, {
        lnum = math.min(problem.line, last) - 1,
        col = 0,
        message = problem.message,
        severity = problem.kind == "syntax" and vim.diagnostic.severity.ERROR or vim.diagnostic.severity.WARN,
        source = "Warden",
      })
    end
    vim.diagnostic.set(M.ns, s.buf, problems)
    draw()
  end)
end

function M.start(opts)
  local s = M.session
  if vim.bo[s.buf].modified then
    vim.notify("Warden: save the plan first. Steps start from the saved file.", vim.log.levels.WARN)
    return
  end
  local step = cursor_step()
  if not step then
    vim.notify("Warden: put the cursor on a step of the plan first.", vim.log.levels.WARN)
    return
  end
  -- A key pressed twice does not start two tasks.
  if s.starting then
    return
  end
  s.starting = true
  rpc.request("startPlanStep", { file = s.file, step = step.id, multi = opts and opts.multi or nil }, function(err, res)
    s.starting = false
    if err then
      vim.notify("Warden: " .. err, vim.log.levels.ERROR)
      return
    end
    vim.notify("Warden: started " .. res.title, vim.log.levels.INFO)
  end)
end

function M.open(file)
  if file and file ~= "" then
    vim.cmd.edit(vim.fn.fnameescape(file))
  end
  local buf = vim.api.nvim_get_current_buf()
  local name = vim.api.nvim_buf_get_name(buf)
  if vim.bo[buf].buftype ~= "" or not name:lower():match("%.d2$") then
    vim.notify("Warden: open a .d2 file first, or name one: :WardenPlan plan.d2", vim.log.levels.WARN)
    return
  end
  if M.is_plan(buf) then
    refresh()
    return
  end
  M.close()
  if not vim.uv.fs_stat(name) then
    vim.notify("Warden: save the plan first.", vim.log.levels.WARN)
    return
  end
  rpc.ensure_started(function(err)
    if err then
      vim.notify("Warden: " .. err, vim.log.levels.ERROR)
      return
    end
    local source_win = vim.fn.bufwinid(buf)
    if source_win == -1 or M.is_plan(buf) then
      return
    end
    local view_buf = vim.api.nvim_create_buf(false, true)
    vim.bo[view_buf].bufhidden = "wipe"
    pcall(vim.api.nvim_buf_set_name, view_buf, "warden://plan/" .. vim.fn.fnamemodify(name, ":t"))
    local win = vim.api.nvim_open_win(view_buf, false, { split = "right", win = source_win })
    for option, value in pairs({
      number = false,
      relativenumber = false,
      signcolumn = "no",
      foldcolumn = "0",
      statuscolumn = "",
      list = false,
      wrap = false,
      spell = false,
      cursorline = false,
      colorcolumn = "",
      winbar = " ",
    }) do
      vim.api.nvim_set_option_value(option, value, { win = win, scope = "local" })
    end
    local s = { buf = buf, file = config.relative_path(name, rpc.state and rpc.state.cwd), win = win, view_buf = view_buf }
    M.session = s

    vim.keymap.set("n", "q", M.close, { buffer = view_buf, silent = true, desc = "Warden: Close plan picture" })
    local group = vim.api.nvim_create_augroup("WardenPlan", { clear = true })
    local function on(events, callback, buffer)
      vim.api.nvim_create_autocmd(events, { group = group, buffer = buffer, callback = callback })
    end
    on({ "BufWritePost", "BufReadPost" }, refresh, buf)
    on({ "CursorMoved", "CursorMovedI" }, function()
      local step = cursor_step()
      if (step and step.id) ~= s.step then
        s.step = step and step.id
        draw()
      end
    end, buf)
    on({ "WinResized", "VimResume", "ColorScheme" }, function()
      draw()
    end)
    on({ "WinClosed", "BufWinLeave" }, function()
      -- The picture belongs to its source: it goes when the plan is no longer on screen.
      vim.schedule(function()
        if M.session == s and (not is_win(s.win) or #vim.fn.win_findbuf(s.buf) == 0) then
          M.close()
        end
      end)
    end)
    refresh()
  end)
end

return M
