---
name: openmausbot-mcp-server
description: "Drive an OpenMausBot team from another MCP client via the official stdio server (`openmausbot mcp`). Use when configuring mcpServers, pairing a token, listing bots/channels, sending work, waiting for conversations, or debugging OMB_PORT / OPENMAUSBOT_TOKEN."
---

# OpenMausBot MCP server

Local stdio MCP server that coordinates the OpenMausBot team while the desktop
app or harness is running. Canonical doc: `docs/mcp-server.md`. Same operations
as CLI commands in `docs/headless-cli.md`.

## What it can do

- List bots and channels (active task, activity).
- Read bounded transcript pages and search (no screenshot pixels).
- Create/edit bot profiles, channels, and task conversations.
- Send work, wait until settle / needs-help, interrupt a turn.
- List model instances; switch an idle bot to an exact available model.

It cannot approve requests, remember permission grants, delete data, import
teams, change credentials, or control computer/VM lifecycle.

## Configure the client

With the `openmausbot` npm package installed (this plugin's `.mcp.json`):

```json
{
  "mcpServers": {
    "openmausbot": {
      "command": "openmausbot",
      "args": ["mcp"]
    }
  }
}
```

Omit `OMB_PORT` so the process can probe `8799`, `18799`, and `28799`. Set
`OMB_PORT` (or `OPENMAUSBOT_URL`) for a custom port such as a self-hosted
server on 9000; a session token also requires a pinned endpoint (below).

From a source checkout:

```json
{
  "mcpServers": {
    "openmausbot": {
      "command": "pnpm",
      "args": ["--dir", "/absolute/path/to/OpenMausBot", "mcp"]
    }
  }
}
```

Packaged desktop builds can run `server/mcp-server.js` under Electron with
`ELECTRON_RUN_AS_NODE=1` (see `docs/mcp-server.md` for macOS / Windows / Ubuntu
paths).

## Pairing (mutating tools)

Packaged builds require a paired session for tools that create, change, send,
switch, interrupt, or run anything. Read-only tools work on loopback without
one. Hosted/shared servers with service loopback trust need a session for almost
every tool, including reads.

1. In OpenMausBot: **Settings → Devices → Add a phone**, reveal the one-time
   code (access at everything for tools that change settings).
2. Exchange locally (strip spaces; use the port shown in Settings if not 8799):

```sh
curl -X POST http://127.0.0.1:8799/api/auth/pair \
  -H 'content-type: application/json' \
  --data '{"code":"YOUR-CODE","label":"Local MCP client"}'
```

3. Put the returned token in the MCP env (never commit it). Set `OMB_PORT` to
   the port pairing used (the one shown in Settings when it is not 8799):

```json
"env": {
  "ELECTRON_RUN_AS_NODE": "1",
  "OMB_PORT": "<port from Settings>",
  "OPENMAUSBOT_TOKEN": "omb_sess_..."
}
```

Revoke under **Settings → Devices** or `openmausbot devices revoke ID` after
`openmausbot login`.

## Connection discovery

With no config, the process probes ports `8799`, `18799`, and `28799` and accepts
only a health response that identifies as OpenMausBot. Set `OMB_PORT` to pin one
port, or `OPENMAUSBOT_URL` for an explicit origin. Plain HTTP only for loopback /
private networks; otherwise HTTPS. When a token is set, also set
`OPENMAUSBOT_URL` or `OMB_PORT` so the credential is never sent while probing.
`OPENMAUSBOT_MCP_TIMEOUT_MS` may be 1_000–120_000.

## Useful tools

| Purpose | Tools |
|---|---|
| Inspect | `get_system_health`, `list_bots`, `list_channels`, `get_bot_messages`, `get_channel_messages`, `search_messages`, `list_available_models` |
| Organize | `create_bot`, `update_bot_profile`, `create_channel`, `update_channel`, `create_task`, `switch_task`, `rename_task` |
| Run | `send_bot_message`, `send_channel_message`, `wait_for_conversation`, `interrupt_conversation`, `set_bot_model` |

`wait_for_conversation` returns `settled`, `needs-user`, `failed`, `stalled`, or
`timed-out` plus a redacted tail — hold the request until the job changes; do
not poll in a tight loop. Optional `send_id` on sends makes retries idempotent.
