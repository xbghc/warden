local function fail(msg)
  io.stderr:write("FAIL: " .. tostring(msg) .. "\n")
  vim.cmd("cq 1")
end

local function assert_eq(actual, expected, label)
  if not vim.deep_equal(actual, expected) then
    fail(string.format("%s: expected %s, got %s", label or "assert_eq", vim.inspect(expected), vim.inspect(actual)))
  end
end

local function assert_true(cond, label)
  if not cond then
    fail(label or "assertion failed")
  end
end

local function eventually(pred, desc, timeout_ms)
  local ok = vim.wait(timeout_ms or 20000, function()
    local res_ok, val = pcall(pred)
    return res_ok and val == true
  end, 25)
  if not ok then
    fail("Timed out waiting for " .. (desc or "condition"))
  end
end

local function read_file(p)
  local f = io.open(p, "rb")
  if not f then
    return nil
  end
  local data = f:read("*a")
  f:close()
  return data
end

local function write_file(p, content)
  local f = assert(io.open(p, "wb"))
  f:write(content)
  f:close()
end

local ok, err = xpcall(function()
  vim.o.columns = 140
  vim.o.lines = 44
  vim.o.swapfile = false
  vim.g.mapleader = " "

  local fixture_raw = assert(read_file(os.getenv("WARDEN_NVIM_FIXTURE")), "missing WARDEN_NVIM_FIXTURE")
  local fixture = vim.json.decode(fixture_raw)

  vim.opt.rtp:append(fixture.pluginDir)

  local notifications = {}
  vim.notify = function(msg, level)
    table.insert(notifications, { msg = msg, level = level })
  end

  local warden = require("warden")
  warden.setup({
    cmd = { fixture.node, fixture.cli, "rpc" },
    config_path = fixture.configPath,
    cwd = fixture.root,
  })

  io.stdout:write("1. Checking idle statusline and initial RPC connection\n")
  assert_eq(warden.statusline(), "", "idle statusline is empty before starting")
  local init_err, snap = warden.rpc.request_sync("getState", {})
  assert_eq(init_err, nil, "initial getState error")
  assert_eq(snap.multiRunCount, 3, "configured Multi-Run count")
  assert_eq(snap.multiRunEnabled, false, "Multi-Run starts disabled")

  io.stdout:write("2. Checking :WardenNew single-run task creation and Floating Cockpit UI\n")
  vim.cmd("WardenNew Rename the greeting")
  eventually(function()
    return warden.statusline() == "[Warden] 1 review"
  end, "statusline to show 1 review")

  vim.cmd("Warden")
  eventually(function()
    return warden.cockpit.is_open()
  end, "Floating Cockpit to open")

  local list_cfg = vim.api.nvim_win_get_config(warden.cockpit.list_win)
  local prev_cfg = vim.api.nvim_win_get_config(warden.cockpit.preview_win)
  assert_eq(list_cfg.relative, "editor", "Cockpit list window is a floating window")
  assert_eq(prev_cfg.relative, "editor", "Cockpit preview window is a floating window")

  local list_lines = table.concat(vim.api.nvim_buf_get_lines(warden.cockpit.list_buf, 0, -1, false), "\n")
  local prev_lines = table.concat(vim.api.nvim_buf_get_lines(warden.cockpit.preview_buf, 0, -1, false), "\n")
  assert_true(list_lines:find("Rename the greeting", 1, true) ~= nil, "Cockpit lists created task")
  assert_true(prev_lines:find("├─ notes/", 1, true) ~= nil, "Cockpit preview renders folder node in changed-files tree")
  assert_true(prev_lines:find("new.txt [New]", 1, true) ~= nil, "Cockpit preview renders nested file leaf in changed-files tree")
  assert_true(prev_lines:find("└─ README.md [Mod]", 1, true) ~= nil, "Cockpit preview renders root file leaf in changed-files tree")
  assert_true(prev_lines:find("+Proposed", 1, true) ~= nil, "Cockpit preview shows live unified diff")

  warden.cockpit.close()
  assert_true(not warden.cockpit.is_open(), "Cockpit closes cleanly leaving 0 sidebars")

  io.stdout:write("3. Checking Fullscreen Native Dual-Pane :diffthis Review Tabpage & file stepping\n")
  local readme_path = fixture.root .. "/README.md"
  vim.cmd("edit " .. vim.fn.fnameescape(readme_path))
  local main_readme_buf = vim.api.nvim_get_current_buf()

  vim.cmd("WardenReview")
  eventually(function()
    return warden.diff.is_open() and #vim.api.nvim_list_tabpages() == 2
  end, "Review Diff Tabpage to open in a dedicated tabpage")

  local sess = warden.diff.session
  assert_true(vim.wo[sess.left_win].diff == true, "left review pane has native diff enabled")
  assert_true(vim.wo[sess.right_win].diff == true, "right review pane has native diff enabled")
  assert_true(vim.bo[sess.right_buf].modifiable == false, "proposed buffer is read-only")
  assert_eq(vim.api.nvim_buf_get_lines(sess.right_buf, 0, -1, false), { "Proposed" }, "proposed README content")

  -- Step to second file (notes/new.txt) and back
  warden.diff.step_file(1)
  assert_eq(vim.api.nvim_buf_get_lines(warden.diff.session.left_buf, 0, -1, false), { "" }, "new file base scratch buffer is empty")
  assert_eq(vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false), { "New" }, "new file proposed content")
  warden.diff.step_file(-1)

  io.stdout:write("4. Checking inline diff comments, queueing while working, cancellation, and live diff refresh\n")
  warden.diff.submit_comment("WAIT_FOR_GATE: inspect greeting", { start_line = 1, end_line = 1, side = "proposed" })
  eventually(function()
    return read_file(fixture.journal .. ".working") ~= nil
  end, "agent to enter gated turn")

  -- Queue two comments while agent is busy, then cancel the second one
  warden.diff.step_file(1) -- notes/new.txt
  warden.diff.submit_comment("Revise note in Neovim", { start_line = 1, end_line = 1, side = "proposed" })
  warden.diff.submit_comment("Cancelled comment", { start_line = 1, end_line = 1, side = "proposed" })
  eventually(function()
    local cand = warden.rpc.state.tasks[1].candidates[1]
    return cand and cand.queuedComments == 2
  end, "2 queued inline comments")

  local marks = vim.api.nvim_buf_get_extmarks(warden.diff.session.right_buf, warden.diff.ns, 0, -1, { details = true })
  assert_true(#marks >= 1, "queued comment extmarks rendered on diff buffer")

  local last_queued_id = warden.rpc.state.tasks[1].candidates[1].queuedCommentItems[2].id
  local del_err, del_res = warden.rpc.request_sync("deleteQueuedComment", {
    taskId = warden.rpc.state.tasks[1].id,
    commentId = last_queued_id,
  })
  assert_eq(del_err, nil, "deleteQueuedComment error")
  assert_eq(del_res.removed, true, "queued comment cancelled")

  write_file(fixture.journal .. ".release", "go")
  eventually(function()
    local t = warden.rpc.state.tasks[1]
    return t and t.status == "review" and vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false)[1] == "Revised note"
  end, "queued comment to auto-flush and refresh open Neovim diff buffer live")

  io.stdout:write("5. Checking unsaved Neovim buffer guard before Accept, atomic apply, and :checktime reload\n")
  vim.api.nvim_buf_set_lines(main_readme_buf, 0, -1, false, { "Unsaved local edit" })
  assert_true(vim.bo[main_readme_buf].modified, "main README buffer is dirty")

  warden.accept()
  assert_eq(read_file(readme_path), "Baseline\n", "dirty buffer guard prevented overwriting unsaved buffer")
  assert_true(warden.diff.is_open(), "review tabpage remains open after blocked accept")

  -- Revert dirty buffer and accept cleanly
  vim.api.nvim_buf_call(main_readme_buf, function()
    vim.cmd("edit!")
  end)
  assert_true(not vim.bo[main_readme_buf].modified, "main README buffer reverted clean")

  warden.diff.accept_current()
  eventually(function()
    return not warden.diff.is_open() and #vim.api.nvim_list_tabpages() == 1
  end, "Review Tabpage to close automatically after acceptance")
  eventually(function()
    return warden.rpc.state.counts.applied == 1
  end, "task to move to Applied")

  assert_eq(read_file(readme_path), "Proposed\n", "README.md written atomically")
  assert_eq(read_file(fixture.root .. "/notes/new.txt"), "Revised note\n", "notes/new.txt written atomically")
  assert_eq(vim.api.nvim_buf_get_lines(main_readme_buf, 0, -1, false), { "Proposed" }, "open Neovim buffer reloaded via :checktime")

  io.stdout:write("6. Checking :WardenTodo on cursor line\n")
  local greet_path = fixture.root .. "/greet.js"
  write_file(greet_path, "const x = 1;\n// TODO: greet by name\n")
  vim.cmd("edit " .. vim.fn.fnameescape(greet_path))
  vim.api.nvim_win_set_cursor(0, { 2, 0 })
  vim.cmd("WardenTodo")
  eventually(function()
    return warden.rpc.state.counts.review == 1
  end, "TODO task to reach review")
  vim.cmd("WardenAccept")
  eventually(function()
    return warden.rpc.state.counts.applied == 2
  end, "TODO task to apply")
  assert_true((read_file(greet_path) or ""):find("export const greet", 1, true) ~= nil, "greet.js updated on disk")

  io.stdout:write("7. Checking Multi-Run (:WardenToggleMulti), candidate cycling in Cockpit & Diff, targeted rejection, and sibling cleanup\n")
  vim.cmd("WardenToggleMulti")
  eventually(function()
    return warden.rpc.state.multiRunEnabled == true
  end, "Multi-Run enabled")
  assert_eq(warden.statusline(), "[Warden] idle [3x]", "statusline shows [3x] Multi-Run badge")

  vim.cmd("WardenNew Multi-run greeting")
  local multi_id
  eventually(function()
    for _, t in ipairs(warden.rpc.state.tasks) do
      if t.title == "Multi-run greeting" and #t.candidates == 3 then
        multi_id = t.id
        return t.candidates[1].status == "review" and t.candidates[2].status == "review" and t.candidates[3].status == "running"
      end
    end
    return false
  end, "2/3 Multi-Run candidates ready while 3rd stays running")

  -- Open Cockpit and verify candidate sub-rows + preview
  vim.cmd("Warden")
  eventually(function()
    return warden.cockpit.is_open()
  end, "Cockpit open on Multi-Run task")
  local multi_list = table.concat(vim.api.nvim_buf_get_lines(warden.cockpit.list_buf, 0, -1, false), "\n")
  assert_true(multi_list:find("1:Minimal", 1, true) ~= nil and multi_list:find("2:Thorough", 1, true) ~= nil, "Cockpit renders candidate rows")
  warden.cockpit.close()

  -- Open Review Diff Tabpage on Candidate #1, verify background task completion never steals window/tab focus,
  -- reject Candidate #2 (discarding only Candidate #2), revise Candidate #1 via inline comment, then accept Candidate #1.
  warden.review(multi_id, "run-1", 1)
  eventually(function()
    return warden.diff.is_open()
  end, "Multi-Run Review Diff Tabpage open")
  assert_eq(vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false), { "Minimal Greeting" }, "Candidate 1 proposed buffer")

  -- Move focus to left window and switch temporarily to origin tabpage while a background task finishes:
  -- background completion must NEVER yank tabpage or window focus!
  vim.api.nvim_set_current_win(warden.diff.session.left_win)
  local origin_tab = warden.diff.session.origin_tab
  vim.api.nvim_set_current_tabpage(origin_tab)
  warden.toggle_multi(false)
  eventually(function()
    return warden.rpc.state.multiRunEnabled == false
  end, "Multi-Run toggled off for background single-run task")
  vim.cmd("WardenNew Branch task")
  local bg_task_id
  eventually(function()
    for _, t in ipairs(warden.rpc.state.tasks) do
      if t.id ~= multi_id and t.status == "review" then
        bg_task_id = t.id
        return true
      end
    end
    return false
  end, "background task to reach Ready for Review")
  assert_eq(vim.api.nvim_get_current_tabpage(), origin_tab, "background task finishing did not steal current tabpage")
  warden.reject(bg_task_id)
  eventually(function()
    for _, t in ipairs(warden.rpc.state.tasks) do
      if t.id == bg_task_id then
        return false
      end
    end
    return true
  end, "warden.reject to discard and delete single-run task")
  assert_eq(read_file(fixture.root .. "/notes/branch.txt"), nil, "rejected task never writes proposed file to disk")

  -- Return to Review Diff Tabpage, step to Candidate #2 and reject Candidate #2 -> switches cleanly back to Candidate #1
  vim.api.nvim_set_current_tabpage(warden.diff.session.tabpage)
  vim.api.nvim_set_current_win(warden.diff.session.right_win)
  warden.diff.step_candidate(1)
  assert_eq(vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false), { "Thorough Greeting" }, "Candidate 2 proposed buffer")

  warden.diff.reject_current()
  eventually(function()
    return warden.diff.is_open()
      and warden.diff.session.run_id == "run-1"
      and vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false)[1] == "Minimal Greeting"
  end, "rejecting Candidate 2 to discard it and switch Review Diff back to remaining Candidate 1")

  warden.diff.submit_comment("Add exclamation", { start_line = 1, end_line = 1, side = "proposed" })
  eventually(function()
    return warden.diff.is_open() and vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false)[1] == "Minimal Greeting!"
  end, "Candidate 1 to resubmit after inline diff comment and update diff live")

  warden.diff.accept_current()
  eventually(function()
    return not warden.diff.is_open() and warden.rpc.state.counts.applied == 3
  end, "Multi-Run task to apply and close review tabpage")

  assert_eq(read_file(readme_path), "Minimal Greeting!\n", "accepted Candidate 1 edits written")
  assert_eq(read_file(fixture.root .. "/notes/multi.txt"), nil, "unaccepted sibling Candidate 2 new file was never written")

  io.stdout:write("8. Checking non-conflicting disk save live diff refresh and automatic conflict re-proposal without :WardenAccept\n")
  warden.toggle_multi(false)
  eventually(function()
    return warden.rpc.state.multiRunEnabled == false
  end, "Multi-Run toggled off for disk conflict check")
  write_file(readme_path, "Header: v1\nBody: keep\nFooter: v1\n")
  vim.cmd("WardenNew Edit footer line")
  local footer_id
  eventually(function()
    for _, t in ipairs(warden.rpc.state.tasks) do
      if t.title == "Edit footer line" and t.status == "review" then
        footer_id = t.id
        return true
      end
    end
    return false
  end, "footer task to reach Ready for Review")

  warden.review(footer_id, "run-1", 1)
  eventually(function()
    return warden.diff.is_open()
  end, "footer Review Diff Tabpage open")
  assert_eq(vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false), { "Header: v1", "Body: keep", "Footer: v2" }, "initial footer proposed buffer")

  -- Non-conflicting disk write updates both left and right diff buffers live without re-running agent
  write_file(readme_path, "Header: v2\nBody: keep\nFooter: v1\n")
  eventually(function()
    local right_lines = vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false)
    local left_lines = vim.api.nvim_buf_get_lines(warden.diff.session.left_buf, 0, -1, false)
    return right_lines[1] == "Header: v2" and right_lines[3] == "Footer: v2" and left_lines[1] == "Header: v2"
  end, "non-conflicting disk save to refresh both Neovim diff panes in place")
  for _, t in ipairs(warden.rpc.state.tasks) do
    if t.id == footer_id then
      assert_eq(t.summary, "Update footer line", "non-conflicting disk save did not re-run agent")
    end
  end

  -- Conflicting disk write automatically re-proposes and refreshes open Neovim diff panes
  write_file(readme_path, "Header: v2\nBody: keep\nFooter: conflict\n")
  eventually(function()
    for _, t in ipairs(warden.rpc.state.tasks) do
      if t.id == footer_id and t.status == "review" and t.summary == "Repaired footer line" then
        local right_lines = vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false)
        local left_lines = vim.api.nvim_buf_get_lines(warden.diff.session.left_buf, 0, -1, false)
        return right_lines[3] == "Footer: v2" and left_lines[3] == "Footer: conflict"
      end
    end
    return false
  end, "conflicting disk save to automatically re-propose and update Neovim diff buffers")

  warden.diff.reject_current()
  eventually(function()
    return not warden.diff.is_open()
  end, "rejecting footer task closes review tabpage")

  io.stdout:write("9. Checking <Up>/<Down> input history switching in mini prompt float\n")
  warden.diff.record_input_history("task", "Multi-line step 1\nMulti-line step 2")
  warden.diff.record_input_history("task", "Latest prompt")
  local submitted_from_history
  local hist_buf, hist_win = warden.diff.open_mini_input({
    history = "task",
    title = "New Warden Task",
    start_insert = false,
  }, function(text)
    submitted_from_history = text
  end)
  local function feed_in_prompt(keys)
    vim.api.nvim_set_current_win(hist_win)
    local raw = vim.api.nvim_replace_termcodes(keys, true, false, true)
    vim.api.nvim_feedkeys(raw, "mx", false)
  end

  -- Type an unsaved draft, then navigate Up through single-line and multi-line history and Down back to draft.
  vim.api.nvim_buf_set_lines(hist_buf, 0, -1, false, { "unsaved draft" })
  vim.api.nvim_win_set_cursor(hist_win, { 1, 13 })
  vim.api.nvim_exec_autocmds("TextChanged", { buffer = hist_buf })

  feed_in_prompt("<Up>")
  assert_eq(vim.api.nvim_buf_get_lines(hist_buf, 0, -1, false), { "Latest prompt" }, "first <Up> recalls newest prompt")

  feed_in_prompt("<Up>")
  assert_eq(
    vim.api.nvim_buf_get_lines(hist_buf, 0, -1, false),
    { "Multi-line step 1", "Multi-line step 2" },
    "second <Up> recalls multi-line prompt"
  )

  -- Consecutive <Up> steps straight past the multi-line prompt without getting stuck on line 2.
  feed_in_prompt("<Up>")
  assert_eq(vim.api.nvim_buf_get_lines(hist_buf, 0, -1, false), { "Edit footer line" }, "third <Up> steps past multi-line prompt to older :WardenNew prompt")

  -- Step back Down to the multi-line prompt, move cursor horizontally to break chain, and verify line movement vs boundary history step.
  feed_in_prompt("<Down>")
  assert_eq(vim.api.nvim_buf_get_lines(hist_buf, 0, -1, false), { "Multi-line step 1", "Multi-line step 2" }, "<Down> returns to multi-line prompt")
  vim.api.nvim_win_set_cursor(hist_win, { 2, 2 })
  vim.api.nvim_exec_autocmds("CursorMoved", { buffer = hist_buf })
  feed_in_prompt("<Up>")
  assert_eq(vim.api.nvim_win_get_cursor(hist_win)[1], 1, "<Up> on line 2 after cursor move steps to line 1 instead of switching history")
  feed_in_prompt("<Up>")
  assert_eq(vim.api.nvim_buf_get_lines(hist_buf, 0, -1, false), { "Edit footer line" }, "<Up> from line 1 switches to older history")

  -- Step all the way Down back to the unsaved draft.
  feed_in_prompt("<Down>")
  feed_in_prompt("<Down>")
  feed_in_prompt("<Down>")
  assert_eq(vim.api.nvim_buf_get_lines(hist_buf, 0, -1, false), { "unsaved draft" }, "<Down> at end of history restores unsaved draft")

  -- Recall Latest prompt and press <CR> to submit; confirm comment history bucket stays isolated.
  feed_in_prompt("<Up>")
  feed_in_prompt("<CR>")
  assert_eq(submitted_from_history, "Latest prompt", "<CR> submits recalled history entry")
  assert_eq(warden.diff.input_history.comment, {}, "comment history bucket remains separate from task history")

  io.stdout:write("10. Checking :tabclose keymap cleanup and RPC restart persistence\n")
  write_file(readme_path, "Baseline\n")
  vim.cmd("WardenNew Rename the greeting")
  local persist_id
  eventually(function()
    for _, t in ipairs(warden.rpc.state.tasks) do
      if t.status == "review" and t.title == "Rename the greeting" then
        persist_id = t.id
        return true
      end
    end
    return false
  end, "persist task to reach Ready for Review")

  vim.cmd("edit " .. vim.fn.fnameescape(readme_path))
  local cleanup_buf = vim.api.nvim_get_current_buf()
  warden.review(persist_id, "run-1", 1)
  eventually(function()
    return warden.diff.is_open()
  end, "Review tabpage opened before :tabclose")

  -- Closing via native :tabclose must trigger autocmd cleanup and strip buffer-local review keymaps from real buffer!
  vim.cmd("tabclose")
  eventually(function()
    return warden.diff.session == nil
  end, ":tabclose autocmd to clear warden.diff.session")
  local leftover_ga = vim.api.nvim_buf_call(cleanup_buf, function()
    return vim.fn.maparg("ga", "n", false, true)
  end)
  assert_true(not (leftover_ga and leftover_ga.buffer == 1), ":tabclose removed buffer-local ga keymap from real buffer")

  -- Restart warden.rpc: persisted Ready for Review submission survives and applies cleanly!
  warden.rpc.stop()
  local restart_err, restarted_snap = warden.rpc.request_sync("getState", {})
  assert_eq(restart_err, nil, "RPC restart getState error")
  local found_persisted = false
  for _, t in ipairs(restarted_snap.tasks or {}) do
    if t.id == persist_id and t.status == "review" then
      found_persisted = true
    end
  end
  assert_true(found_persisted, "persisted Ready for Review submission survives Neovim RPC restart")
  warden.reject(persist_id)
  eventually(function()
    for _, t in ipairs(warden.rpc.state.tasks or {}) do
      if t.id == persist_id then
        return false
      end
    end
    return true
  end, "persisted task rejected after RPC restart")

  warden.rpc.stop()
  io.stdout:write("All warden.nvim assertions passed.\n")
end, debug.traceback)

if not ok then
  fail(err)
end
vim.cmd("qa!")
