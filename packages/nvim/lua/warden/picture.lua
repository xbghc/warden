-- Draws one PNG in a window with the kitty graphics protocol, in its Unicode placeholder form: the
-- picture is sent once under a numeric id, and cells holding U+10EEEE with that id as their color
-- show it. The cells are ordinary text, so Neovim moves and redraws the picture with its window.
-- https://sw.kovidgoyal.net/kitty/graphics-protocol/#unicode-placeholders

local config = require("warden.config")

local M = {
  -- Tests take what would go to the terminal.
  writer = nil,
  ids = nil,
  shown = nil,
}

local ESC = "\27"
local PLACEHOLDER = vim.fn.nr2char(0x10EEEE, true)
local CHUNK = 4096

-- The combining characters that number rows and columns, from kitty's rowcolumn-diacritics.txt.
local numbers = {}
for hex in ([[
  0305 030D 030E 0310 0312 033D 033E 033F 0346 034A 034B 034C
  0350 0351 0352 0357 035B 0363 0364 0365 0366 0367 0368 0369
  036A 036B 036C 036D 036E 036F 0483 0484 0485 0486 0487 0592
  0593 0594 0595 0597 0598 0599 059C 059D 059E 059F 05A0 05A1
  05A8 05A9 05AB 05AC 05AF 05C4 0610 0611 0612 0613 0614 0615
  0616 0617 0657 0658 0659 065A 065B 065D 065E 06D6 06D7 06D8
  06D9 06DA 06DB 06DC 06DF 06E0 06E1 06E2 06E4 06E7 06E8 06EB
  06EC 0730 0732 0733 0735 0736 073A 073D 073F 0740 0741 0743
  0745 0747 0749 074A 07EB 07EC 07ED 07EE 07EF 07F0 07F1 07F3
  0816 0817 0818 0819 081B 081C 081D 081E 081F 0820 0821 0822
  0823 0825 0826 0827 0829 082A 082B 082C 082D 0951 0953 0954
  0F82 0F83 0F86 0F87 135D 135E 135F 17DD 193A 1A17 1A75 1A76
  1A77 1A78 1A79 1A7A 1A7B 1A7C 1B6B 1B6D 1B6E 1B6F 1B70 1B71
  1B72 1B73 1CD0 1CD1 1CD2 1CDA 1CDB 1CE0 1DC0 1DC1 1DC3 1DC4
  1DC5 1DC6 1DC7 1DC8 1DC9 1DCB 1DCC 1DD1 1DD2 1DD3 1DD4 1DD5
  1DD6 1DD7 1DD8 1DD9 1DDA 1DDB 1DDC 1DDD 1DDE 1DDF 1DE0 1DE1
  1DE2 1DE3 1DE4 1DE5 1DE6 1DFE 20D0 20D1 20D4 20D5 20D6 20D7
  20DB 20DC 20E1 20E7 20E9 20F0 2CEF 2CF0 2CF1 2DE0 2DE1 2DE2
  2DE3 2DE4 2DE5 2DE6 2DE7 2DE8 2DE9 2DEA 2DEB 2DEC 2DED 2DEE
  2DEF 2DF0 2DF1 2DF2 2DF3 2DF4 2DF5 2DF6 2DF7 2DF8 2DF9 2DFA
  2DFB 2DFC 2DFD 2DFE 2DFF A66F A67C A67D A6F0 A6F1 A8E0 A8E1
  A8E2 A8E3 A8E4 A8E5 A8E6 A8E7 A8E8 A8E9 A8EA A8EB A8EC A8ED
  A8EE A8EF A8F0 A8F1 AAB0 AAB2 AAB3 AAB7 AAB8 AABE AABF AAC1
  FE20 FE21 FE22 FE23 FE24 FE25 FE26 10A0F 10A38 1D185 1D186 1D187
  1D188 1D189 1D1AA 1D1AB 1D1AC 1D1AD 1D242 1D243 1D244
]]):gmatch("%x+") do
  table.insert(numbers, vim.fn.nr2char(tonumber(hex, 16), true))
end

local function known_terminal()
  local env = vim.env
  local term = (env.TERM or ""):lower()
  local program = (env.TERM_PROGRAM or ""):lower()
  if env.KITTY_WINDOW_ID or term:find("kitty", 1, true) then
    return true
  end
  if env.GHOSTTY_RESOURCES_DIR or term:find("ghostty", 1, true) or program == "ghostty" then
    return true
  end
  -- Rex is built on Ghostty's terminal library.
  return env.REX_SERVER ~= nil or term:find("rex", 1, true) ~= nil or program == "rex"
end

--- Why no picture can be drawn here, or nil when one can.
function M.unavailable()
  local wanted = config.options.plan_picture
  if wanted == false then
    return "The picture is turned off (plan_picture = false)."
  end
  if not vim.o.termguicolors then
    return "The picture needs 'termguicolors'."
  end
  if wanted ~= true then
    if not M.writer and #vim.api.nvim_list_uis() == 0 then
      return "There is no terminal to draw the picture in."
    end
    if not known_terminal() then
      return "This terminal is not known to show pictures (kitty, Ghostty and Rex are). Set plan_picture = true to try."
    end
  end
  return nil
end

local tty
--- Neovim's own streams do not block, so a long write through them can stop halfway and mix with
--- what the interface draws. A blocking descriptor of the same terminal writes it whole.
local function open_tty()
  if tty ~= nil then
    return tty
  end
  tty = false
  local ok, ffi = pcall(require, "ffi")
  if not ok or vim.fn.has("win32") == 1 then
    return tty
  end
  pcall(ffi.cdef, "char *ttyname(int fd);")
  for _, fd in ipairs({ 2, 1, 0 }) do
    local found, name = pcall(function()
      local p = ffi.C.ttyname(fd)
      return p ~= nil and ffi.string(p) or nil
    end)
    if found and name then
      tty = vim.uv.fs_open(name, vim.uv.constants.O_WRONLY + vim.uv.constants.O_NOCTTY, 0) or false
      break
    end
  end
  return tty
end

local function write(data)
  if M.writer then
    M.writer(data)
    return
  end
  if vim.env.TMUX and vim.env.TMUX ~= "" then
    data = ESC .. "Ptmux;" .. data:gsub(ESC, ESC .. ESC) .. ESC .. "\\"
  end
  -- Newer versions of Neovim send it in order with their own output.
  if vim.api.nvim_ui_send and pcall(vim.api.nvim_ui_send, data) then
    return
  end
  local fd = open_tty()
  if not fd then
    pcall(vim.api.nvim_chan_send, vim.v.stderr, data)
    return
  end
  local sent = 0
  while sent < #data do
    local count = vim.uv.fs_write(fd, data:sub(sent + 1), -1)
    if not count or count <= 0 then
      return
    end
    sent = sent + count
  end
end

local function command(control, payload)
  write(ESC .. "_G" .. control .. ";" .. (payload or "") .. ESC .. "\\")
end

--- Width and height of one character cell in pixels; a common size when the terminal does not say.
function M.cell_size()
  local ok, ffi = pcall(require, "ffi")
  if ok and vim.fn.has("win32") == 0 then
    pcall(
      ffi.cdef,
      [[
        typedef struct { unsigned short row, col, xpixel, ypixel; } warden_winsize;
        int ioctl(int, unsigned long, ...);
      ]]
    )
    local request = ffi.os == "Linux" and 0x5413 or 0x40087468
    local found, width, height = pcall(function()
      local size = ffi.new("warden_winsize")
      for _, fd in ipairs({ 1, 2, 0 }) do
        if ffi.C.ioctl(fd, request, size) == 0 and size.xpixel > 0 and size.ypixel > 0 and size.col > 0 and size.row > 0 then
          return size.xpixel / size.col, size.ypixel / size.row
        end
      end
    end)
    if found and width then
      return width, height
    end
  end
  return 10, 20
end

local function forget(id)
  command(("a=d,d=I,i=%d,q=2"):format(id))
end

--- Sends a base64 PNG and returns the rows of text that show it, with the highlight they need.
function M.show(png, width, height, max_cols, max_rows)
  local cell_w, cell_h = M.cell_size()
  local cols = math.max(1, math.min(math.ceil(width / cell_w), max_cols, #numbers))
  local rows = math.max(1, math.min(math.ceil(height / cell_h), max_rows, #numbers))
  if not M.ids then
    -- Ids are shared by everything in one terminal window, so another Neovim there needs its own.
    math.randomseed(vim.uv.hrtime() % 2147483647)
    local first = math.random(0x100000, 0xEFFFFE)
    M.ids = { first, first + 1 }
  end
  -- The next picture takes the other id: the one on screen stays until its cells are replaced.
  local previous = M.shown
  local id = previous == M.ids[1] and M.ids[2] or M.ids[1]
  local first = ("a=T,U=1,q=2,f=100,t=d,i=%d,c=%d,r=%d,"):format(id, cols, rows)
  for at = 1, #png, CHUNK do
    command(("%sm=%d"):format(at == 1 and first or "", at + CHUNK <= #png and 1 or 0), png:sub(at, at + CHUNK - 1))
  end
  M.shown = id
  local group = "WardenPlanPicture" .. id
  vim.api.nvim_set_hl(0, group, { fg = id })
  local lines = {}
  for row = 1, rows do
    local cells = {}
    for col = 1, cols do
      cells[col] = PLACEHOLDER .. numbers[row] .. numbers[col]
    end
    lines[row] = table.concat(cells)
  end
  return lines, group, function()
    if previous and previous ~= M.shown then
      forget(previous)
    end
  end
end

function M.clear()
  if M.shown then
    forget(M.shown)
    M.shown = nil
  end
end

return M
