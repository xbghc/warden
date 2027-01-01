# @xbghc/warden

Warden keeps you in control of what an agent changes. Launch a non-interactive task from your
terminal (returning immediately in the background by default, or waiting with `--wait`), let an ACP
agent or the Anthropic Messages API read your folder and persist a proposed edit list, and review,
comment on, accept or reject it either from the CLI or live in the VS Code extension and Neovim
plugin. Nothing touches your files until you accept, and accepting writes directly from disk with
zero extra model calls.

## Install

```sh
npm install -g @xbghc/warden
```

Requires Node.js 20 or newer.

## Configure

Create `~/.config/warden/config.jsonc` or `config.json` (or under `$XDG_CONFIG_HOME/warden/`, shared
with the VS Code extension's **Open Config** action and Neovim). If no Warden configuration file
exists, Warden automatically falls back to `warden.*` entries in your global VS Code User
`settings.json` — never from a project folder's own files.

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

Or configure named API providers (`wireApi`: `"anthropic"`, `"openai-chat"` or
`"openai-responses"`, supporting both `"envKey"` and `"apiKey"`) and mix multiple providers and
models in `multiRunAgents`:

```jsonc
{
  "agent": "api",
  "modelProvider": "deepseek",
  "model": "deepseek-chat",
  "modelProviders": {
    "anthropic": {
      "envKey": "ANTHROPIC_API_KEY" // or "apiKey": "sk-ant-..."
    },
    "deepseek": {
      "name": "DeepSeek",
      "wireApi": "openai-chat",
      "baseUrl": "https://api.deepseek.com/v1",
      "envKey": "DEEPSEEK_API_KEY",
      "model": "deepseek-chat"
    }
  },
  "multiRunAgents": [
    { "provider": "anthropic", "model": "claude-sonnet-4-6", "label": "Claude" },
    { "provider": "openai", "model": "gpt-4.1", "label": "GPT" },
    { "provider": "deepseek", "model": "deepseek-chat", "label": "DeepSeek" }
  ]
}
```

## Usage

```sh
# Start a task in the background and exit immediately (appears live in VS Code / Neovim)
warden "Extract duplicate retry logic into a helper"

# Or wait in the foreground until the proposal turn finishes submitting (--wait / -w)
warden --wait "Extract duplicate retry logic into a helper"

# Launch all parallel candidate slots configured in multiRunAgents for one task
warden --multi "Extract duplicate retry logic into a helper"

# Inspect the proposed diffs, accept (0 model calls), reject or send feedback to revise
warden diff [<task-id>] [--run <id|label>]
warden accept [<task-id>] [--run <id|label>]
warden reject [<task-id>] [--run <id|label>]
warden comment <task-id> "Use exponential backoff" [--file src/retry.ts --line 12-18] [-w]
warden stop [<task-id>] [--run <id|label>]

# Start a task from a TODO or FIXME comment at path:line (1-based), or list TODOs
warden todo src/client.ts:42
warden todos

# List the steps of a D2 plan, or start a task for one of them
warden plan login.d2
warden plan login.d2 --start refresh

# Verify configuration and test connecting to the configured ACP agent
warden check

# List, move or delete saved tasks (shared with the VS Code extension and Neovim plugin)
warden list
warden move-branch <task-id>
warden delete <task-id>

# Start the stdio JSON-RPC server used by warden.nvim
warden rpc
```

`warden diff` prints what each waiting submission is (its summary and a list of the changed files
with their added and removed line counts), then one unified diff per file with Git's file headers.
On an interactive terminal it renders that through [delta](https://github.com/dandavison/delta) when
`delta` is installed: syntax-highlighted, paged, with `n` and `N` stepping between files and hunks.
Warden asks delta for file navigation, line numbers and, from 120 columns, two side-by-side columns;
the theme and every other option come from the `[delta]` section of your own Git configuration
(`~/.gitconfig`). The `.git/config` of the folder under review is not read, and no `delta` or `less`
inside that folder is run. Without delta, or when the output is piped, `--no-color` or `NO_COLOR` is
set, or `--json` is passed, the diff is printed as it is, so `warden diff | delta` gives you delta
with your configuration alone, and other diff tools work too.

For a review with a file panel, inline comments and accept or reject, open the waiting submission in
Neovim with [warden.nvim](../nvim/README.md): `nvim +WardenReview`.

### Plans

A plan is a D2 file you write yourself: a box is a step, an arrow is an order, a Markdown block is a
note, a `tooltip` holds the details for the agent, and `class: done` marks what you have finished.
Warden never changes the file. `warden plan` lists the steps in their order, with a `+` before the
done ones:

```text
+ token    Extract the token check
  refresh  Refresh automatically      after token
  migrate  Migrate the old endpoints  after token
  test     Cover both paths           after refresh, migrate
```

`--start <step>` starts a task for a step in the background, like any other task (`--wait` and
`--multi` work too). The order holds nothing back: any step that is not done can start. The list
does not need `d2`. See [Plans](https://github.com/xbghc/warden/blob/main/docs/workflow.md#plans).

Pass `--json` to any command for structured machine-readable output.

## License

MIT
