# @xbghc/warden

Warden keeps you in control of what an agent changes. Run a task from your terminal, let an ACP
agent or the Anthropic Messages API read your folder and propose edits, review the unified diff,
and decide whether to accept or send feedback. Nothing touches your files until you accept.

## Install

```sh
npm install -g @xbghc/warden
```

Requires Node.js 20 or newer.

## Configure

Create `~/.config/warden/config.json` (or `$XDG_CONFIG_HOME/warden/config.json`). If no Warden CLI
configuration file exists, Warden automatically falls back to `warden.*` entries in your global
VS Code User `settings.json` — never from a project folder's own files.

```json
{
  "agent": "acp",
  "acpAllowedTools": ["*"],
  "acpAgents": {
    "my-agent": {
      "command": "/absolute/path/to/acp-agent",
      "args": []
    }
  },
  "multiRunAgents": [
    { "agent": "my-agent", "label": "Minimal", "prompt": "Keep the diff minimal; add no new files." },
    { "agent": "my-agent", "label": "Thorough", "prompt": "Cover edge cases and extract clean helpers." }
  ]
}
```

Or use the Anthropic Messages API directly (`ANTHROPIC_API_KEY` or an `ant auth login` profile):

```json
{
  "agent": "anthropic",
  "anthropicModel": "claude-haiku-5-5"
}
```

## Usage

```sh
# Start a task immediately, review its unified diff, and accept or send feedback
warden "Extract duplicate retry logic into a helper"

# Launch all parallel candidate slots configured in multiRunAgents for one task
warden --multi "Extract duplicate retry logic into a helper"

# Draft, inspect, run a step from, or clear the current branch's external Markdown plan
warden plan "Plan migrating session tokens to short-lived JWTs"
warden plan
warden plan --step 1
warden plan --clear

# Run a task from a TODO or FIXME comment at path:line (1-based)
warden todo src/client.ts:42

# Verify configuration and test connecting to the configured ACP agent
warden check

# List, move or delete saved tasks (shared with the VS Code extension and Neovim plugin)
warden list
warden move-branch <task-id>
warden delete <task-id>

# List TODO and FIXME comments in the folder
warden todos

# Start the stdio JSON-RPC server used by warden.nvim
warden rpc
```

When a submission arrives, type `y` (or `accept`) to apply all edits atomically, `r` (or `reject`)
to discard that result, `s` (in `--multi` mode) to cycle to the next candidate submission, enter a
comment to send the submission back to that candidate for revision, or type `q` (or press `Ctrl+C`)
to stop without changing any file. Accepting any candidate automatically stops all sibling candidate
runs.

## License

MIT
