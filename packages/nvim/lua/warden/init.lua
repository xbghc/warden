local cockpit = require("warden.cockpit")
local config = require("warden.config")
local diff = require("warden.diff")
local rpc = require("warden.rpc")
local statusline = require("warden.statusline")

local M = {
  commands_registered = false,
}

function M.open()
  cockpit.open()
end

function M.toggle()
  cockpit.toggle()
end

function M.close()
  cockpit.close()
end

function M.new_task(prompt, opts)
  local use_multi = opts and opts.multi
  if prompt and vim.trim(prompt) ~= "" then
    rpc.request("createTask", {
      prompt = vim.trim(prompt),
      multi = use_multi,
    }, function(err, res)
      if err then
        vim.notify("Warden: " .. err, vim.log.levels.ERROR)
        return
      end
      vim.notify("Warden: started task — " .. ((res and res.title) or vim.trim(prompt)), vim.log.levels.INFO)
    end)
    return
  end
  cockpit.open_new_task_prompt(use_multi)
end

function M.review(task_id, run_id, file_idx)
  diff.open(task_id, run_id, file_idx)
end

function M.accept(task_id, run_id)
  if diff.is_open() and not task_id then
    diff.accept_current()
    return
  end
  rpc.ensure_started(function(start_err)
    if start_err then
      vim.notify("Warden: " .. start_err, vim.log.levels.ERROR)
      return
    end
    local target_task
    for _, t in ipairs((rpc.state and rpc.state.tasks) or {}) do
      if (task_id and t.id == task_id) or (not task_id and t.onCurrentBranch and t.status == "review") then
        target_task = t
        break
      end
    end
    if not target_task then
      vim.notify("Warden: no submission is waiting for review.", vim.log.levels.WARN)
      return
    end
    local files = target_task.files or {}
    if run_id then
      for _, c in ipairs(target_task.candidates or {}) do
        if c.runId == run_id then
          files = c.files or {}
          break
        end
      end
    end
    local dirty = diff.dirty_target_buffers(rpc.state.cwd, files)
    if #dirty > 0 then
      vim.notify("Warden: save or revert " .. table.concat(dirty, ", ") .. " before accepting.", vim.log.levels.ERROR)
      return
    end
    rpc.request("acceptEdits", { taskId = target_task.id, runId = run_id }, function(err, res)
      if err then
        vim.notify("Warden: " .. err, vim.log.levels.ERROR)
        return
      end
      if res and res.applied then
        local cwd = rpc.state.cwd
        if diff.is_open() then
          diff.close()
        end
        diff.reload_applied_buffers(cwd, res.files)
        vim.notify(string.format("Warden: applied (%d file(s) written).", #(res.files or {})), vim.log.levels.INFO)
      elseif res and res.stale then
        vim.notify("Warden: edits no longer matched files on disk; agent was asked to repair.", vim.log.levels.WARN)
      end
    end)
  end)
end

function M.reject(comment, task_id, run_id)
  if diff.is_open() and not task_id then
    diff.reject_current(comment)
    return
  end
  rpc.ensure_started(function(start_err)
    if start_err then
      vim.notify("Warden: " .. start_err, vim.log.levels.ERROR)
      return
    end
    local target_task
    for _, t in ipairs((rpc.state and rpc.state.tasks) or {}) do
      if (task_id and t.id == task_id) or (not task_id and t.onCurrentBranch and t.status == "review") then
        target_task = t
        break
      end
    end
    if not target_task then
      vim.notify("Warden: no submission is waiting for review.", vim.log.levels.WARN)
      return
    end
    local send = function(text)
      rpc.request("rejectEdits", { taskId = target_task.id, runId = run_id, comment = text or "" }, function(err)
        if err then
          vim.notify("Warden: " .. err, vim.log.levels.ERROR)
        else
          vim.notify("Warden: sent rejection feedback.", vim.log.levels.INFO)
        end
      end)
    end
    if comment ~= nil then
      send(comment)
    else
      diff.open_mini_input({
        title = "Reject — " .. target_task.title,
        footer = "<CR>:Send Feedback  <C-j>:Newline  <Esc>:Cancel",
      }, send)
    end
  end)
end

function M.implement_todo(opts)
  local buf_name = vim.api.nvim_buf_get_name(0)
  if buf_name == "" then
    vim.notify("Warden: open a saved file containing a TODO or FIXME comment first.", vim.log.levels.WARN)
    return
  end
  local line = vim.api.nvim_win_get_cursor(0)[1]
  rpc.ensure_started(function(start_err)
    if start_err then
      vim.notify("Warden: " .. start_err, vim.log.levels.ERROR)
      return
    end
    local cwd = (rpc.state and rpc.state.cwd) or config.options.cwd or vim.fn.getcwd()
    local norm_buf = vim.fs.normalize(vim.fn.fnamemodify(buf_name, ":p"))
    local norm_cwd = vim.fs.normalize(vim.fn.fnamemodify(cwd, ":p")):gsub("/+$", "")
    local rel = norm_buf
    local cmp_buf = vim.fn.has("win32") == 1 and norm_buf:lower() or norm_buf
    local cmp_cwd = vim.fn.has("win32") == 1 and norm_cwd:lower() or norm_cwd
    if cmp_buf:sub(1, #cmp_cwd + 1) == cmp_cwd .. "/" then
      rel = norm_buf:sub(#norm_cwd + 2)
    end
    rpc.request("implementTodo", {
      file = rel,
      line = line,
      multi = opts and opts.multi or nil,
    }, function(err, res)
      if err then
        vim.notify("Warden: " .. err, vim.log.levels.ERROR)
        return
      end
      vim.notify("Warden: implementing TODO — " .. ((res and res.title) or (rel .. ":" .. line)), vim.log.levels.INFO)
    end)
  end)
end

function M.list_todos()
  rpc.request("listTodos", {}, function(err, res)
    if err then
      vim.notify("Warden: " .. err, vim.log.levels.ERROR)
      return
    end
    local todos = (res and res.todos) or {}
    if #todos == 0 then
      vim.notify("Warden: no TODO or FIXME comments found.", vim.log.levels.INFO)
      return
    end
    vim.ui.select(todos, {
      prompt = "Implement TODO with Warden:",
      format_item = function(item)
        return string.format("%s:%d [%s] %s", item.path, item.line, item.marker, item.text or "")
      end,
    }, function(choice)
      if not choice then
        return
      end
      rpc.request("implementTodo", { file = choice.path, line = choice.line }, function(i_err, i_res)
        if i_err then
          vim.notify("Warden: " .. i_err, vim.log.levels.ERROR)
        else
          vim.notify("Warden: implementing TODO — " .. ((i_res and i_res.title) or choice.path), vim.log.levels.INFO)
        end
      end)
    end)
  end)
end

function M.toggle_multi(explicit)
  rpc.request("toggleMultiRun", { enabled = explicit }, function(err, res)
    if err then
      vim.notify("Warden: " .. err, vim.log.levels.WARN)
      return
    end
    local on = res and res.multiRunEnabled
    vim.notify(string.format("Warden: Multi-Run %s", on and string.format("ON (%dx)", res.multiRunCount) or "OFF"), vim.log.levels.INFO)
  end)
end

function M.statusline()
  return statusline.statusline()
end

function M.lualine_component()
  return statusline.lualine()
end

function M.register_commands()
  if M.commands_registered then
    return
  end
  M.commands_registered = true

  vim.api.nvim_create_user_command("Warden", function(cmd)
    local arg = vim.trim(cmd.args or "")
    if arg ~= "" then
      M.new_task(arg, cmd.bang and { multi = true } or nil)
    else
      M.toggle()
    end
  end, { nargs = "*", bang = true, desc = "Toggle Warden Floating Cockpit or run a task (:Warden! for Multi-Run)" })

  vim.api.nvim_create_user_command("WardenNew", function(cmd)
    local arg = vim.trim(cmd.args or "")
    M.new_task(arg ~= "" and arg or nil, cmd.bang and { multi = true } or nil)
  end, { nargs = "*", bang = true, desc = "Create a new Warden task (:WardenNew! for Multi-Run)" })

  vim.api.nvim_create_user_command("WardenReview", function()
    M.review()
  end, { desc = "Open fullscreen native dual-pane diff for the active Warden submission" })

  vim.api.nvim_create_user_command("WardenAccept", function()
    M.accept()
  end, { desc = "Accept active Warden submission" })

  vim.api.nvim_create_user_command("WardenReject", function(cmd)
    local arg = vim.trim(cmd.args or "")
    M.reject(arg ~= "" and arg or nil)
  end, { nargs = "*", desc = "Reject active Warden submission with feedback" })

  vim.api.nvim_create_user_command("WardenTodo", function(cmd)
    M.implement_todo(cmd.bang and { multi = true } or nil)
  end, { bang = true, desc = "Implement TODO/FIXME comment on current cursor line with Warden (:WardenTodo! for Multi-Run)" })

  vim.api.nvim_create_user_command("WardenTodos", function()
    M.list_todos()
  end, { desc = "Pick a workspace TODO/FIXME comment to implement with Warden" })

  vim.api.nvim_create_user_command("WardenToggleMulti", function()
    M.toggle_multi()
  end, { desc = "Toggle Warden Multi-Run candidate mode" })

  local group = vim.api.nvim_create_augroup("WardenLifecycle", { clear = true })
  vim.api.nvim_create_autocmd("ColorScheme", {
    group = group,
    callback = function()
      config.apply_highlights()
    end,
  })
  vim.api.nvim_create_autocmd("VimLeavePre", {
    group = group,
    callback = function()
      rpc.stop()
    end,
  })
end

function M.setup(opts)
  local cfg = config.setup(opts)
  M.register_commands()

  if cfg.keymaps and type(cfg.keymaps) == "table" then
    local km = cfg.keymaps
    if km.cockpit and km.cockpit ~= "" then
      vim.keymap.set("n", km.cockpit, M.toggle, { silent = true, desc = "Warden: Toggle Cockpit" })
    end
    if km.new_task and km.new_task ~= "" then
      vim.keymap.set("n", km.new_task, function()
        M.new_task()
      end, { silent = true, desc = "Warden: New Task" })
    end
    if km.review and km.review ~= "" then
      vim.keymap.set("n", km.review, function()
        M.review()
      end, { silent = true, desc = "Warden: Review Diff" })
    end
    if km.implement_todo and km.implement_todo ~= "" then
      vim.keymap.set("n", km.implement_todo, M.implement_todo, { silent = true, desc = "Warden: Implement TODO" })
    end
    if km.list_todos and km.list_todos ~= "" then
      vim.keymap.set("n", km.list_todos, M.list_todos, { silent = true, desc = "Warden: List TODOs" })
    end
    if km.toggle_multi and km.toggle_multi ~= "" then
      vim.keymap.set("n", km.toggle_multi, function()
        M.toggle_multi()
      end, { silent = true, desc = "Warden: Toggle Multi-Run" })
    end
  end
  return M
end

M.rpc = rpc
M.cockpit = cockpit
M.diff = diff

return M
