local rpc = require("warden.rpc")

local M = {}

function M.statusline()
  local s = rpc.state
  if not s or not s.counts then
    return ""
  end
  local review = s.counts.review or 0
  local running = s.counts.running or 0
  local multi = s.multiRunEnabled and (s.multiRunCount or 0) > 0
  if review == 0 and running == 0 and not multi then
    return ""
  end

  local parts = {}
  if review > 0 then
    table.insert(parts, string.format("%d review", review))
  end
  if running > 0 then
    table.insert(parts, string.format("%d running", running))
  end
  local body = #parts > 0 and table.concat(parts, " · ") or "idle"
  local badge = multi and string.format(" [%dx]", s.multiRunCount) or ""
  return "[Warden] " .. body .. badge
end

function M.lualine()
  return {
    function()
      return M.statusline()
    end,
    cond = function()
      return M.statusline() ~= ""
    end,
  }
end

return M
