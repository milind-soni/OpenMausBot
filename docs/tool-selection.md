# Tool selection

Open a bot's **Access → Tool selection** settings to reduce the tools sent to
its model. This is useful for local models with a small context window.

- **All current tools** keeps the existing engine and integration defaults.
- **Custom selection**, with **Only allow listed tools** checked, offers only
  the tools in Allow. An empty Allow list selects **no tools**.
- Uncheck **Only allow listed tools** to keep the current catalog except for
  tools in Exclude. Exclude always wins.

Enter one selector per line, then choose **Save tool selection**. You can save while
the bot works. Added tools appear from its next turn; removed tools may stop
sooner. Stop its turns to remove access from tools it already loaded. A failed
save never grants newly enabled tools. Changes that remove tool access can
remain active in the running app even if saving fails; retry the save to keep
them after a restart. Duplicating a bot preserves its selection from the moment
the copy is created.

To use a selection for new bots, open **New bot defaults → Access → Tool
selection**, configure Allow and Exclude, and save the defaults. New bots inherit
that selection; existing bots keep theirs. You can change the selection in a
bot’s creation review or its Access settings afterward.

## Names and examples

Use the tool's original, case-sensitive name, before any model-specific alias:

```text
native:read
mcp:mail:read_notes
```

`native:*` includes the engine's native tools. `mcp:mail:*` includes all tools
on the configured server named `mail`. Partial wildcards, such as
`native:read*`, are invalid. A valid name that is not available selects
nothing; it does not fall back to all tools. The Allow and Exclude lists each
accept up to 256 selectors, with at most 1024 characters per selector.

**Pi drafting**, with Only allow listed tools checked:

```text
native:read
native:edit
native:write
```

**Pi with one custom MCP tool**:

```text
mcp:mail:read_notes
```

Select the `mail` server in the existing MCP servers card too. A selector
does not enable a disabled server, connect an account, or grant integration
access.

Pi sends the selected MCP schemas directly to the model.

**OpenMausBot's own tools** sit on the server named `agents`. A few of them do
several things, and each of those things has a name of its own, which a
selector can use. `trigger`, `delete_trigger` and `trigger_info` also cover
everything they do by their own names; for the other tools, the tool's name
means what the table lists for it:

| Tool | Names of what it does |
| --- | --- |
| `trigger_info` | `list_triggers`, `list_trigger_events` (`action: "events"`) |
| `trigger` | `create_trigger` (`action: "create"`), `manage_trigger` (every other action) |
| `delete_trigger` | `manage_trigger` (its delete) |
| `manage_room` | `create_room` (`action: "create"`), `manage_room` (every other action) |
| `session_search` | `session_read` (with `thread_id` and `message_id`), `session_search` |
| `show_widget` | `update_widget` (with `widget_id`), `show_widget` |
| `show_html` | `update_html` (with `app_id`), `show_html` |
| `x_search` | `x_user_posts`, `x_post`, `x_profile` (by `action`), `x_search` |

So `mcp:agents:trigger` in Exclude removes every change to a trigger but
deleting, which `mcp:agents:delete_trigger` removes; `mcp:agents:create_trigger`
only stops creating one, and `mcp:agents:manage_trigger` still stops every other
change, deleting included. A tool is listed when the selection allows any of what it does; each call is
checked against what it does.

On this computer, excluding `mcp:computer:write_file` also excludes
`edit_file`, and excluding `mcp:computer:read_file` also excludes
`search_text`. Excluding only the newer tool leaves the older one.

## Engine support

| Engines | Available selection |
| --- | --- |
| Pi, Grok API, Grok Build, OpenAI compatible, Mistral, MiniMax | Native and app-supplied MCP tools |
| Claude | App-supplied MCP tools and native exclusions by name; keep `native:*` in Allow and do not exclude `native:*` |
| Codex, GitHub Copilot, Gemini, Kimi, Droid, OpenCode Go, Qwen, Hermes, Custom ACP, Antigravity | App-supplied MCP tools; keep `native:*` in Allow and do not exclude native tools |
| Boat native | Meaningful tool restrictions are unsupported |

Grok Build names its built-in tools as Cursor does (`native:read`, `native:edit`,
`native:generateImage`, ...), and a name it does not know stops the turn instead
of passing. Its exclusions apply to the main agent loop: a subagent it launches
through `native:task` keeps its own tools. A scoped Grok Build turn loads none
of the person's or the project's own Grok Build settings, so only the selected
servers are there. Scoped Claude
requires a modern CLI with strict MCP isolation and cannot inherit its native
MCP configuration; it removes the built-in tools Exclude names, such as
`native:GenerateImage`, and cannot narrow built-ins with Allow. Scoped Codex
checks its effective MCP configuration before starting the prompt. Each Codex
MCP mount keeps independent private gate settings on new and resumed threads;
custom servers retain approval prompts.

Unsupported restrictions and malformed saved selections stop the turn with a
setup error. The settings warning is deliberate: it does not claim an engine
can enforce a restriction that its contract does not support. Native selection
for the other CLI engines remains a later contribution requiring verified
provider contracts.

## Approvals and access

Selection narrows available tools. Existing approval modes, guest restrictions,
integration permissions and host-control confirmation still apply. Auto or
Full approval does not re-enable an excluded tool. MCP discovery and calls are
both filtered, including URL-backed servers and zero result budgets.

This is tool availability, not a sandbox for commands, file access or
credentials. Allowing a shell tool still allows that tool's existing authority.
Bot-proposed profile changes cannot edit this owner setting.
