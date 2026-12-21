if vim.g.loaded_warden_nvim then
  return
end
vim.g.loaded_warden_nvim = 1

if vim.fn.has("nvim-0.10") ~= 1 then
  return
end

require("warden.config").apply_highlights()
require("warden").register_commands()
