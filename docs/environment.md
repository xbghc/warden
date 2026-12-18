# Platform

Warden runs in the VS Code workspace extension host on Windows, Linux and macOS. The packaged
extension is bundled JavaScript with no native addons, and needs neither Git nor a separate Node
installation. CI runs the tests and the packaged extension on all three platforms.

In Remote SSH, WSL and Dev Containers, install Warden into the remote extension host. The user's
folder, the ACP agent process, Warden's data directory and, on the `anthropic` channel, the API
credentials are all on that host. Virtual workspaces are unsupported because agents and edits need
a real filesystem.

An ACP agent must be an executable on the same host that speaks ACP over stdio. To use Warden's edit
tools it must also start stdio MCP servers named in `session/new`.
