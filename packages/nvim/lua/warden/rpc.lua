local config = require("warden.config")

local M = {
  proc = nil,
  proc_gen = 0,
  starting = false,
  ready = false,
  next_id = 0,
  pending = {},
  queue_before_start = {},
  subscribers = {},
  state = nil,
  seen_review_keys = {},
  suppress_review_notify = nil,
}

local function plugin_repo_root()
  local src = debug.getinfo(1, "S").source
  if src:sub(1, 1) == "@" then
    src = src:sub(2)
  end
  -- .../packages/nvim/lua/warden/rpc.lua -> repo root is 5 levels up
  return vim.fn.fnamemodify(src, ":p:h:h:h:h:h")
end

function M.resolve_cmd()
  local opts = config.options
  local base
  if type(opts.cmd) == "table" and #opts.cmd > 0 then
    base = vim.deepcopy(opts.cmd)
  elseif type(opts.cmd) == "string" and opts.cmd ~= "" then
    base = { opts.cmd, "rpc" }
  elseif vim.fn.executable("warden") == 1 then
    base = { "warden", "rpc" }
  else
    local local_cli = plugin_repo_root() .. "/packages/cli/dist/cli.cjs"
    if vim.uv.fs_stat(local_cli) and vim.fn.executable("node") == 1 then
      base = { "node", local_cli, "rpc" }
    end
  end

  if not base then
    return nil, 'Warden CLI was not found on PATH. Install it with: npm install -g @xbghc/warden'
  end

  local cwd = opts.cwd or vim.fn.getcwd()
  table.insert(base, "--cwd")
  table.insert(base, cwd)
  if opts.config_path and opts.config_path ~= "" then
    table.insert(base, "--config")
    table.insert(base, opts.config_path)
  end
  return base, nil
end

function M.on_state(fn)
  table.insert(M.subscribers, fn)
  return function()
    for i, item in ipairs(M.subscribers) do
      if item == fn then
        table.remove(M.subscribers, i)
        break
      end
    end
  end
end

local function update_state(snapshot)
  if type(snapshot) ~= "table" then
    return
  end
  local prev_had_state = M.state ~= nil
  M.state = snapshot

  -- Track newly ready submissions for quiet background notifications.
  local active_keys = {}
  for _, task in ipairs(snapshot.tasks or {}) do
    if task.onCurrentBranch and task.status == "review" then
      for _, cand in ipairs(task.candidates or {}) do
        if cand.status == "review" then
          local key = task.id .. ":" .. cand.runId .. ":" .. tostring(cand.summary or "")
          active_keys[key] = true
          if prev_had_state and not M.seen_review_keys[key] and config.options.notify_on_review then
            if not (M.suppress_review_notify and M.suppress_review_notify()) then
              local label = task.multi and (" [" .. cand.label .. "]") or ""
              vim.notify(string.format("Warden: Ready for review — %s%s (:Warden)", task.title, label), vim.log.levels.INFO)
            end
          end
        end
      end
    end
  end
  M.seen_review_keys = active_keys

  for _, fn in ipairs(vim.deepcopy(M.subscribers)) do
    pcall(fn, snapshot)
  end
  pcall(vim.cmd, "redrawstatus")
end

local function handle_line(line)
  if line == "" then
    return
  end
  local ok, msg = pcall(vim.json.decode, line, { luanil = { object = true, array = true } })
  if not ok or type(msg) ~= "table" then
    return
  end
  if msg.id ~= nil and msg.id ~= vim.NIL then
    local cb = M.pending[msg.id]
    M.pending[msg.id] = nil
    if cb then
      if msg.error then
        cb(msg.error.message or "RPC request failed", nil)
      else
        cb(nil, msg.result)
      end
    end
  elseif msg.method == "stateChanged" and type(msg.params) == "table" then
    update_state(msg.params)
  end
end

local function send_raw(method, params, cb)
  if not M.proc then
    if cb then
      cb("Warden RPC process is not running.", nil)
    end
    return
  end
  M.next_id = M.next_id + 1
  local id = M.next_id
  if cb then
    M.pending[id] = cb
  end
  local payload = vim.json.encode({
    jsonrpc = "2.0",
    id = id,
    method = method,
    params = params or vim.empty_dict(),
  }) .. "\n"
  M.proc:write(payload)
end

function M.ensure_started(cb)
  if M.proc and M.ready then
    if cb then
      cb(nil, M.state)
    end
    return
  end
  if cb then
    table.insert(M.queue_before_start, cb)
  end
  if M.starting then
    return
  end

  local argv, err = M.resolve_cmd()
  if not argv then
    local waiters = M.queue_before_start
    M.queue_before_start = {}
    for _, waiter in ipairs(waiters) do
      waiter(err, nil)
    end
    return
  end

  M.proc_gen = M.proc_gen + 1
  local my_gen = M.proc_gen
  M.starting = true
  local stdout_buf = ""

  local ok, proc_or_err = pcall(vim.system, argv, {
    stdin = true,
    text = true,
    stdout = function(read_err, data)
      if read_err or not data then
        return
      end
      stdout_buf = stdout_buf .. data
      while true do
        local nl = stdout_buf:find("\n", 1, true)
        if not nl then
          break
        end
        local line = stdout_buf:sub(1, nl - 1):gsub("\r$", "")
        stdout_buf = stdout_buf:sub(nl + 1)
        vim.schedule(function()
          if M.proc_gen ~= my_gen then
            return
          end
          handle_line(line)
        end)
      end
    end,
    stderr = function(_err, _data) end,
  }, function(_exit)
    vim.schedule(function()
      if M.proc_gen ~= my_gen then
        return
      end
      M.proc = nil
      M.ready = false
      M.starting = false
      local pending = M.pending
      M.pending = {}
      for _, pending_cb in pairs(pending) do
        pcall(pending_cb, "Warden RPC server exited.", nil)
      end
      local waiters = M.queue_before_start
      M.queue_before_start = {}
      for _, waiter in ipairs(waiters) do
        pcall(waiter, "Warden RPC server exited during startup.", nil)
      end
    end)
  end)

  if not ok then
    M.starting = false
    local waiters = M.queue_before_start
    M.queue_before_start = {}
    for _, waiter in ipairs(waiters) do
      waiter(tostring(proc_or_err), nil)
    end
    return
  end

  M.proc = proc_or_err
  send_raw("initialize", { multiRunEnabled = config.options.multi_run == true }, function(init_err, snapshot)
    M.starting = false
    if init_err then
      M.ready = false
      local waiters = M.queue_before_start
      M.queue_before_start = {}
      for _, waiter in ipairs(waiters) do
        pcall(waiter, init_err, nil)
      end
      return
    end
    M.ready = true
    update_state(snapshot)
    local waiters = M.queue_before_start
    M.queue_before_start = {}
    for _, waiter in ipairs(waiters) do
      pcall(waiter, nil, snapshot)
    end
  end)
end

function M.request(method, params, cb)
  M.ensure_started(function(start_err)
    if start_err then
      if cb then
        cb(start_err, nil)
      else
        vim.notify("Warden: " .. start_err, vim.log.levels.ERROR)
      end
      return
    end
    send_raw(method, params, function(req_err, result)
      if method == "getState" and not req_err and type(result) == "table" then
        update_state(result)
      end
      if cb then
        cb(req_err, result)
      elseif req_err then
        vim.notify("Warden: " .. req_err, vim.log.levels.ERROR)
      end
    end)
  end)
end

function M.request_sync(method, params, timeout_ms)
  local done = false
  local out_err, out_res
  M.request(method, params, function(err, res)
    out_err = err
    out_res = res
    done = true
  end)
  local ok = vim.wait(timeout_ms or 15000, function()
    return done
  end, 15)
  if not ok then
    return "Timed out waiting for Warden RPC (" .. method .. ")", nil
  end
  return out_err, out_res
end

function M.stop()
  if not M.proc and not M.starting then
    return
  end
  M.proc_gen = M.proc_gen + 1
  local p = M.proc
  M.proc = nil
  M.ready = false
  M.starting = false
  local pending = M.pending
  M.pending = {}
  for _, pending_cb in pairs(pending) do
    pcall(pending_cb, "Warden RPC stopped.", nil)
  end
  local waiters = M.queue_before_start
  M.queue_before_start = {}
  for _, waiter in ipairs(waiters) do
    pcall(waiter, "Warden RPC stopped.", nil)
  end
  if p then
    pcall(function()
      p:write(vim.json.encode({ jsonrpc = "2.0", id = 999999, method = "shutdown", params = vim.empty_dict() }) .. "\n")
    end)
    vim.defer_fn(function()
      pcall(function()
        p:kill(15)
      end)
    end, 300)
  end
end

return M
