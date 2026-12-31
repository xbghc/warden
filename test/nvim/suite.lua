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

local function press(keys)
  vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes(keys, true, false, true), "mx", false)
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
  local panel = require("warden.panel")
  local function panel_lines()
    return vim.api.nvim_buf_get_lines(warden.diff.session.panel.buf, 0, -1, false)
  end
  local function panel_cursor()
    return vim.api.nvim_win_get_cursor(warden.diff.session.panel.win)[1]
  end
  local function right_lines()
    return vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false)
  end
  assert_true(vim.wo[sess.left_win].diff == true, "left review pane has native diff enabled")
  assert_true(vim.wo[sess.right_win].diff == true, "right review pane has native diff enabled")
  assert_true(vim.bo[sess.right_buf].modifiable == false, "proposed buffer is read-only")

  -- The file panel lists the submission as a tree, directories first, and the review starts on its first row.
  assert_true(panel.is_open(sess.panel), "file panel opens with the review tabpage")
  assert_eq(vim.api.nvim_tabpage_list_wins(sess.tabpage), { sess.panel.win, sess.left_win, sess.right_win }, "panel is the leftmost window")
  assert_eq(vim.api.nvim_win_get_width(sess.panel.win), panel.WIDTH, "file panel width")
  assert_true(
    math.abs(vim.api.nvim_win_get_width(sess.left_win) - vim.api.nvim_win_get_width(sess.right_win)) <= 1,
    "diff panes share the remaining width equally"
  )
  assert_true(vim.wo[sess.panel.win].diff == false, "file panel takes no part in the diff")
  assert_true(vim.bo[sess.panel.buf].modifiable == false, "file panel buffer is read-only")
  assert_eq(panel_lines(), { "Changes (2)", "notes/", "  A new.txt +1", "M README.md +1 -1" }, "file panel tree with line counts")
  assert_eq(panel_cursor(), 3, "panel cursor on the selected file")
  assert_eq(vim.api.nvim_get_current_win(), sess.right_win, "opening the review focuses the proposed pane")
  assert_eq(vim.api.nvim_buf_get_lines(sess.left_buf, 0, -1, false), { "" }, "new file base scratch buffer is empty")
  assert_eq(right_lines(), { "New" }, "new file proposed content")

  -- A terminal resize keeps the panel at its width and the two diff panes equal.
  vim.o.columns = 130
  vim.cmd("doautocmd VimResized")
  assert_eq(vim.api.nvim_win_get_width(sess.panel.win), panel.WIDTH, "file panel keeps its width after a resize")
  assert_true(
    math.abs(vim.api.nvim_win_get_width(sess.left_win) - vim.api.nvim_win_get_width(sess.right_win)) <= 1,
    "diff panes are equal again after a resize"
  )
  vim.o.columns = 140
  vim.cmd("doautocmd VimResized")

  -- <Tab> / <S-Tab> step through the files in the panel's order and wrap around.
  press("<Tab>")
  assert_eq(right_lines(), { "Proposed" }, "<Tab> opens the next file of the panel")
  assert_eq(panel_cursor(), 4, "panel cursor follows <Tab>")
  assert_eq(vim.api.nvim_get_current_win(), warden.diff.session.right_win, "<Tab> in a diff pane keeps focus in the diff")
  press("<Tab>")
  assert_eq(right_lines(), { "New" }, "<Tab> wraps to the first file")
  press("<S-Tab>")
  assert_eq(right_lines(), { "Proposed" }, "<S-Tab> opens the previous file")

  -- <leader>e focuses the panel; k skips the directory row; <CR> shows the entry and stays in the panel.
  press("<leader>e")
  assert_eq(vim.api.nvim_get_current_win(), warden.diff.session.panel.win, "<leader>e focuses the file panel")
  press("k")
  assert_eq(panel_cursor(), 3, "k moves to the previous file entry")
  press("k")
  assert_eq(panel_cursor(), 3, "k stops at the first file entry instead of a directory or the header")
  assert_eq(right_lines(), { "Proposed" }, "moving the panel cursor selects nothing")
  press("<CR>")
  assert_eq(right_lines(), { "New" }, "<CR> opens the diff of the entry under the cursor")
  assert_eq(vim.api.nvim_get_current_win(), warden.diff.session.panel.win, "<CR> keeps focus in the file panel")
  assert_true(vim.wo[warden.diff.session.left_win].diff and vim.wo[warden.diff.session.right_win].diff, "diff stays enabled after selecting from the panel")

  -- i switches to a flat list in submission order; the selection is kept and stepping follows the new order.
  press("i")
  assert_eq(panel_lines(), { "Changes (2)", "M README.md +1 -1", "A notes/new.txt +1" }, "file panel flat list")
  assert_eq(panel_cursor(), 3, "selected file keeps the cursor after switching the listing")
  assert_eq(right_lines(), { "New" }, "switching the listing keeps the selected file")
  press("<Tab>")
  assert_eq(right_lines(), { "Proposed" }, "<Tab> wraps in list order")
  assert_eq(vim.api.nvim_get_current_win(), warden.diff.session.panel.win, "<Tab> in the panel keeps focus in the panel")
  press("i")
  assert_eq(panel_lines()[2], "notes/", "i switches back to the tree")

  -- <leader>b hides the panel and returns focus to the diff; the diff panes take the freed width.
  press("<leader>b")
  assert_true(not panel.is_open(warden.diff.session.panel), "<leader>b hides the file panel")
  assert_eq(vim.api.nvim_get_current_win(), warden.diff.session.right_win, "hiding the panel from inside it focuses the proposed pane")
  assert_eq(#vim.api.nvim_tabpage_list_wins(warden.diff.session.tabpage), 2, "only the two diff panes remain")
  press("<Tab>")
  assert_eq(right_lines(), { "New" }, "<Tab> still follows the panel's order while the panel is hidden")
  press("<S-Tab>")
  press("<leader>b")
  assert_true(panel.is_open(warden.diff.session.panel), "<leader>b shows the file panel again")
  assert_eq(panel_cursor(), 4, "reopened panel marks the selected file")
  assert_eq(vim.api.nvim_get_current_win(), warden.diff.session.right_win, "showing the panel leaves focus in the diff")

  -- A panel window the user closed by hand is a hidden panel: refreshes skip it and <leader>e brings it back.
  vim.api.nvim_win_close(warden.diff.session.panel.win, true)
  eventually(function()
    return panel.prefs.visible == false
  end, "closing the panel window to count as hiding the panel")
  assert_true(warden.diff.is_open(), "closing the panel window leaves the review open")
  warden.diff.step_file(1)
  warden.diff.step_file(-1)
  assert_eq(right_lines(), { "Proposed" }, "stepping works without the panel window")
  press("<leader>e")
  assert_true(panel.is_open(warden.diff.session.panel), "<leader>e reopens a closed file panel")
  assert_eq(panel.prefs.visible, true, "<leader>e makes the panel visible again")
  vim.api.nvim_set_current_win(warden.diff.session.right_win)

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
  assert_eq(panel_lines(), { "Changes (2)", "notes/", "  A new.txt +1", "M README.md +1 -1" }, "file panel lists the revised submission")
  assert_eq(panel_cursor(), 3, "panel cursor stays on the file under review after a revision")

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
  warden.review(multi_id, "run-1")
  eventually(function()
    return warden.diff.is_open()
  end, "Multi-Run Review Diff Tabpage open")
  assert_eq(vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false), { "Minimal Greeting" }, "Candidate 1 proposed buffer")
  assert_eq(panel_lines(), { "Changes (1)", "M README.md +1 -1" }, "file panel lists Candidate 1")

  -- A user browsing the panel keeps their cursor row and window while unrelated state updates arrive.
  warden.diff.focus_panel()
  vim.api.nvim_win_set_cursor(warden.diff.session.panel.win, { 1, 0 })

  -- Move focus to left window and switch temporarily to origin tabpage while a background task finishes:
  -- background completion must NEVER yank tabpage or window focus!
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
  assert_eq(vim.api.nvim_get_current_win(), warden.diff.session.panel.win, "background updates left focus in the file panel")
  assert_eq(panel_cursor(), 1, "background updates left the panel cursor where the user put it")
  vim.api.nvim_set_current_win(warden.diff.session.right_win)
  warden.diff.step_candidate(1)
  assert_eq(panel_lines(), { "Changes (2)", "notes/", "  A multi.txt +1", "M README.md +1 -1" }, "file panel lists Candidate 2")
  assert_eq(panel_cursor(), 3, "switching candidates starts at the panel's first file")
  assert_eq(vim.api.nvim_buf_get_name(warden.diff.session.right_buf):match("[^/]+$"), "multi.txt", "Candidate 2 opens on its first file in panel order")
  press("<Tab>")
  assert_eq(vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false), { "Thorough Greeting" }, "Candidate 2 proposed buffer")

  -- Candidate #3 is still running: it has no files, and the panel must not keep showing Candidate #2's.
  warden.diff.step_candidate(1)
  assert_eq(warden.diff.session.run_id, "run-3", "stepped to the running candidate")
  assert_eq(panel_lines(), { "Changes (0)" }, "file panel is empty for a candidate without a submission")
  warden.diff.step_candidate(-1)
  assert_eq(panel_lines()[1], "Changes (2)", "stepping back lists Candidate 2 again")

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

  -- Hiding the panel is a preference for this Neovim session: the next review opens without it.
  warden.review(footer_id, "run-1")
  eventually(function()
    return warden.diff.is_open()
  end, "footer Review Diff Tabpage open")
  warden.diff.toggle_panel()
  warden.diff.close()
  assert_eq(#vim.api.nvim_list_tabpages(), 1, "closing the review closes its tabpage")
  warden.review(footer_id, "run-1")
  eventually(function()
    return warden.diff.is_open()
  end, "footer Review Diff Tabpage reopened")
  assert_true(not panel.is_open(warden.diff.session.panel), "a hidden file panel stays hidden in the next review")
  assert_eq(#vim.api.nvim_tabpage_list_wins(warden.diff.session.tabpage), 2, "review opens with only the diff panes")
  warden.diff.toggle_panel()
  assert_eq(panel_lines(), { "Changes (1)", "M README.md +1 -1" }, "file panel shown on demand")
  assert_eq(vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false), { "Header: v1", "Body: keep", "Footer: v2" }, "initial footer proposed buffer")

  -- Non-conflicting disk write updates both left and right diff buffers live without re-running agent
  write_file(readme_path, "Header: v2\nBody: keep\nFooter: v1\n")
  eventually(function()
    local right_lines = vim.api.nvim_buf_get_lines(warden.diff.session.right_buf, 0, -1, false)
    local left_lines = vim.api.nvim_buf_get_lines(warden.diff.session.left_buf, 0, -1, false)
    return right_lines[1] == "Header: v2" and right_lines[3] == "Footer: v2" and left_lines[1] == "Header: v2"
  end, "non-conflicting disk save to refresh both Neovim diff panes in place")
  assert_eq(panel_lines(), { "Changes (1)", "M README.md +1 -1" }, "file panel line counts follow the saved file")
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

  -- With the review tabpage as the only tabpage, closing the review cannot close the tabpage; the panel
  -- window must still go so no dead panel is left beside the user's files.
  vim.cmd("tabonly")
  local last_panel_win = warden.diff.session.panel.win
  warden.diff.reject_current()
  eventually(function()
    return not warden.diff.is_open()
  end, "rejecting footer task closes review tabpage")
  assert_true(not vim.api.nvim_win_is_valid(last_panel_win), "file panel window closes with the review even when the tabpage stays")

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
  warden.review(persist_id, "run-1")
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

  io.stdout:write("11. Checking file panel order, winbar position, sibling refresh, dropped file, narrow terminals and closing a diff pane\n")
  local panel = require("warden.panel")
  assert_eq(panel.prefs.visible, true, "closing a whole review tabpage did not count as hiding the panel")
  write_file(fixture.root .. "/zeta.txt", "one\ntwo\nthree\n")
  vim.cmd("WardenNew Panel order task")
  local order_id
  eventually(function()
    for _, t in ipairs(warden.rpc.state.tasks) do
      if t.title == "Panel order task" and t.status == "review" then
        order_id = t.id
        return true
      end
    end
    return false
  end, "panel order task to reach Ready for Review")
  warden.review(order_id, "run-1")
  eventually(function()
    return warden.diff.is_open()
  end, "panel order Review Diff Tabpage open")

  local function order_lines()
    return vim.api.nvim_buf_get_lines(warden.diff.session.panel.buf, 0, -1, false)
  end
  local function shown()
    return vim.api.nvim_buf_get_name(warden.diff.session.right_buf):match("[^/]+$")
  end
  local function position()
    return vim.wo[warden.diff.session.left_win].winbar:match("File (%d+/%d+): ")
  end
  local function panes_equal()
    local s = warden.diff.session
    return math.abs(vim.api.nvim_win_get_width(s.left_win) - vim.api.nvim_win_get_width(s.right_win)) <= 1
  end

  -- The submission lists zeta.txt, src/b.txt, src/a/deep.txt, alpha.txt; the tree puts directories first.
  assert_eq(
    order_lines(),
    { "Changes (4)", "src/", "  a/", "    A deep.txt +1", "  A b.txt +1", "A alpha.txt +1", "M zeta.txt +1 -1" },
    "file panel tree of a nested submission"
  )
  assert_eq({ shown(), position() }, { "deep.txt", "1/4" }, "review opens on the tree's first file, not the submission's")
  local seen = {}
  for _ = 1, 4 do
    press("<Tab>")
    table.insert(seen, shown() .. " " .. position())
  end
  assert_eq(seen, { "b.txt 2/4", "alpha.txt 3/4", "zeta.txt 4/4", "deep.txt 1/4" }, "<Tab> follows the tree's order and the winbar counts in it")

  -- In list order the same file is third, and stepping follows the submission's order.
  press("<leader>e")
  press("i")
  assert_eq(
    order_lines(),
    { "Changes (4)", "M zeta.txt +1 -1", "A src/b.txt +1", "A src/a/deep.txt +1", "A alpha.txt +1" },
    "file panel list of a nested submission"
  )
  assert_eq({ shown(), position() }, { "deep.txt", "3/4" }, "switching the listing renumbers the file under review")
  press("<Tab>")
  assert_eq({ shown(), position() }, { "alpha.txt", "4/4" }, "<Tab> follows the list's order")
  press("<S-Tab>")
  press("i")
  assert_eq({ shown(), position() }, { "deep.txt", "1/4" }, "back in the tree")
  vim.api.nvim_set_current_win(warden.diff.session.right_win)

  -- A revision that changes another file redraws the panel although the file under review is unchanged.
  warden.diff.submit_comment("Grow alpha", { start_line = 1, end_line = 1, side = "proposed" })
  eventually(function()
    return warden.diff.is_open() and order_lines()[6] == "A alpha.txt +2"
  end, "line count of a sibling file to follow the revision")
  assert_eq(shown(), "deep.txt", "the file under review stays after a sibling changed")
  assert_eq(vim.api.nvim_win_get_cursor(warden.diff.session.panel.win)[1], 4, "panel cursor stays on the file under review")

  -- A revision that drops the file under review moves the review to the panel's first file.
  warden.diff.submit_comment("Drop deep", { start_line = 1, end_line = 1, side = "proposed" })
  eventually(function()
    return warden.diff.is_open() and order_lines()[1] == "Changes (3)" and shown() == "b.txt"
  end, "review to move to the panel's first file after its file left the submission")
  assert_eq(order_lines(), { "Changes (3)", "src/", "  A b.txt +1", "A alpha.txt +2", "M zeta.txt +1 -1" }, "file panel after a file was dropped")
  assert_eq(position(), "1/3", "winbar position after a file was dropped")

  -- Below MIN_COLUMNS the panel gives its width back to the diff panes, and returns when there is room.
  vim.o.columns = 100
  vim.cmd("doautocmd VimResized")
  assert_true(not panel.is_open(warden.diff.session.panel), "file panel hides in a narrow terminal")
  assert_true(panes_equal() and vim.api.nvim_win_get_width(warden.diff.session.left_win) >= 49, "diff panes share a narrow terminal")
  assert_eq(panel.prefs.visible, true, "hiding for lack of room is not the user's preference")
  vim.o.columns = 140
  vim.cmd("doautocmd VimResized")
  assert_true(panel.is_open(warden.diff.session.panel), "file panel returns when the terminal is wide again")
  assert_eq(order_lines()[1], "Changes (3)", "returned panel is drawn")
  assert_true(panes_equal(), "diff panes equal beside the returned panel")

  -- Asked for in a narrow terminal, the panel stays through later resizes until the user hides it.
  vim.o.columns = 100
  vim.cmd("doautocmd VimResized")
  press("<leader>b")
  assert_true(panel.is_open(warden.diff.session.panel), "<leader>b shows the panel in a narrow terminal")
  vim.o.columns = 96
  vim.cmd("doautocmd VimResized")
  assert_true(panel.is_open(warden.diff.session.panel), "a panel the user asked for survives a resize")
  press("<leader>b")
  vim.o.columns = 140
  vim.cmd("doautocmd VimResized")
  assert_true(not panel.is_open(warden.diff.session.panel), "a panel the user hid stays hidden in a wide terminal")
  press("<leader>b")
  assert_true(panel.is_open(warden.diff.session.panel), "panel shown again")

  -- A review opened in a narrow terminal starts without the panel.
  warden.diff.close()
  vim.o.columns = 80
  warden.review(order_id, "run-1")
  eventually(function()
    return warden.diff.is_open()
  end, "review reopened at 80 columns")
  assert_true(not panel.is_open(warden.diff.session.panel), "review opens without the panel at 80 columns")
  assert_true(panes_equal() and vim.api.nvim_win_get_width(warden.diff.session.left_win) >= 39, "diff panes are half of an 80 column terminal")
  vim.o.columns = 140
  vim.cmd("doautocmd VimResized")
  assert_true(panel.is_open(warden.diff.session.panel), "panel appears once the terminal is wide enough")

  -- Quitting a diff pane closes the whole review; the panel must not keep a dead review alive.
  local dead_panel_win = warden.diff.session.panel.win
  vim.api.nvim_win_close(warden.diff.session.left_win, true)
  eventually(function()
    return not warden.diff.is_open() and #vim.api.nvim_list_tabpages() == 1
  end, "closing a diff pane to close the review tabpage")
  assert_true(not vim.api.nvim_win_is_valid(dead_panel_win), "file panel closed with the review")
  assert_eq(warden.diff.session, nil, "no review session is left behind")
  assert_eq(panel.prefs.visible, true, "closing the review is not hiding the panel")
  warden.reject(order_id)
  eventually(function()
    for _, t in ipairs(warden.rpc.state.tasks or {}) do
      if t.id == order_id then
        return false
      end
    end
    return true
  end, "panel order task rejected")

  io.stdout:write("12. Checking :WardenPlan: list, picture, done, starting a step, broken plans and cleanup\n")
  local plan_path = fixture.root .. "/login.d2"
  local function plan_text(first)
    return table.concat({
      first,
      "token: 抽出 token 校验 {",
      "  tooltip: ||md",
      '    fixture-tools [["add_file",{"path":"token.js","content":"ok\\n"}],["submit",{"summary":"Extract the check"}]]',
      "  ||",
      "}",
      "refresh: 自动刷新",
      "token -> refresh",
      "说明: |md",
      "  只改登录",
      "|",
      "",
    }, "\n")
  end
  write_file(plan_path, plan_text("# 登录改造"))
  vim.cmd("WardenPlan " .. vim.fn.fnameescape(plan_path))
  local plan = warden.plan
  local function view_lines()
    return vim.api.nvim_buf_get_lines(plan.session.view_buf, 0, -1, false)
  end
  eventually(function()
    return plan.is_open() and view_lines()[1] ~= ""
  end, "the plan to open")
  local plan_buf = vim.api.nvim_get_current_buf()
  local plan_win = vim.api.nvim_get_current_win()
  assert_eq(vim.api.nvim_tabpage_list_wins(0), { plan_win, plan.session.win }, "the picture is to the right and the cursor stays in the source")
  -- No interface is attached here, so the right window lists the steps instead of drawing them.
  assert_eq({ view_lines()[1], view_lines()[2] }, {
    "    token    抽出 token 校验",
    "    refresh  自动刷新         after token",
  }, "plan as a list")
  assert_eq(vim.wo[plan_win].winbar, "", "the source window gets no bar of its own")

  if vim.fn.has("win32") == 0 then
    local sent = {}
    require("warden.picture").writer = function(data)
      table.insert(sent, data)
    end
    vim.o.termguicolors = true
    require("warden.config").options.plan_picture = true
    vim.cmd("WardenPlan")
    eventually(function()
      return view_lines()[1]:find(vim.fn.nr2char(0x10EEEE, true), 1, true) ~= nil
    end, "the picture to replace the list")
    assert_true(sent[1]:find("^\27_Ga=T,U=1,q=2,f=100,t=d,i=%d+,c=1,r=1,m=0;iVBOR") ~= nil, "the PNG goes to the terminal as data")
    local id = tonumber(sent[1]:match("i=(%d+)"))
    local mark = vim.api.nvim_buf_get_extmarks(plan.session.view_buf, plan.ns, 0, -1, { details = true })[1]
    assert_eq(vim.api.nvim_get_hl(0, { name = mark[4].hl_group }).fg, id, "the cells carry the picture's id as their color")

    -- Moving to another step marks it in a new picture, and the old one is freed.
    vim.api.nvim_win_set_cursor(plan_win, { 7, 0 })
    vim.cmd("doautocmd CursorMoved")
    eventually(function()
      return sent[#sent]:find("a=d,d=I,i=" .. id, 1, true) ~= nil
    end, "the previous picture to be freed")
    assert_true(vim.wo[plan.session.win].winbar:find("login.d2", 1, true) ~= nil, "the bar names the plan")

    -- A plan that d2 cannot read keeps the last picture and says why.
    write_file(plan_path, plan_text("# D2_FAILS"))
    vim.cmd("edit")
    eventually(function()
      return vim.wo[plan.session.win].winbar:find("Line 2: unexpected text", 1, true) ~= nil
    end, "the reason d2 gave")
    assert_true(view_lines()[1]:find(vim.fn.nr2char(0x10EEEE, true), 1, true) ~= nil, "the last picture stays")
    write_file(plan_path, plan_text("# 登录改造"))
    vim.cmd("edit")
  end

  notifications = {}
  vim.api.nvim_win_set_cursor(plan_win, { 3, 0 })
  vim.bo[plan_buf].modified = true
  press("<leader>wt")
  assert_true(notifications[#notifications].msg:find("save the plan first", 1, true) ~= nil, "unsaved plan is not started")
  vim.bo[plan_buf].modified = false
  vim.api.nvim_win_set_cursor(plan_win, { 10, 0 })
  press("<leader>wt")
  assert_true(notifications[#notifications].msg:find("put the cursor on a step", 1, true) ~= nil, "a note is not started")
  vim.api.nvim_win_set_cursor(plan_win, { 3, 0 })
  local function plan_tasks()
    return vim.tbl_filter(function(task)
      return task.title == "抽出 token 校验"
    end, warden.rpc.state.tasks)
  end
  notifications = {}
  press("<leader>wt")
  press("<leader>wt")
  eventually(function()
    return vim.iter(notifications):any(function(row)
      return row.msg == "Warden: started 抽出 token 校验"
    end)
  end, "the start to be announced")
  eventually(function()
    return #plan_tasks() > 0 and plan_tasks()[1].status == "review"
  end, "the step under the cursor to run as an ordinary task")
  assert_eq(#plan_tasks(), 1, "a key pressed twice starts one task")
  assert_eq(plan.session.plan.steps[1].done, false, "a submission does not make a step done")
  assert_eq(read_file(plan_path), plan_text("# 登录改造"), "Warden never writes the plan")

  -- The user marks the step, and Warden shows it and does not start it again.
  write_file(plan_path, plan_text("token.class: done"))
  vim.cmd("edit")
  eventually(function()
    return plan.session.plan.steps[1].done
  end, "the user's mark to be read")
  press("<leader>wt")
  eventually(function()
    return notifications[#notifications].msg:find('"token" is marked done', 1, true) ~= nil
  end, "a finished step to be refused")

  write_file(plan_path, "token -> refresh -> token\n")
  vim.cmd("edit")
  eventually(function()
    return #vim.diagnostic.get(plan_buf) == 1
  end, "a circle to be marked in the source")
  assert_eq(vim.diagnostic.get(plan_buf)[1].message, "These arrows form a circle: token -> refresh -> token.", "circle")

  vim.api.nvim_win_close(plan.session.win, true)
  eventually(function()
    return plan.session == nil
  end, "closing the picture to end the plan view")
  assert_eq(#vim.diagnostic.get(plan_buf), 0, "no marks are left in the source")
  vim.cmd("WardenPlan")
  eventually(plan.is_open, "the plan to open again")
  vim.cmd("edit " .. vim.fn.fnameescape(readme_path))
  eventually(function()
    return plan.session == nil and #vim.api.nvim_tabpage_list_wins(0) == 1
  end, "leaving the plan to close its picture")
  notifications = {}
  vim.cmd("WardenPlan")
  assert_true(notifications[1].msg:find("open a .d2 file first", 1, true) ~= nil, "other files are not plans")

  warden.rpc.stop()
  io.stdout:write("All warden.nvim assertions passed.\n")
end, debug.traceback)

if not ok then
  fail(err)
end
vim.cmd("qa!")
