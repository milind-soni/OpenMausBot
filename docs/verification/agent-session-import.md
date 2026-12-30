# Import a terminal agent session

A conversation started in Claude Code, Codex, Pi, Antigravity, Muse Code,
DeepSeek Harness, Grok, Hermes, OpenCode, OpenCode 2, or OpenClaw on this
computer can be opened as an OpenMausBot conversation: its chat is imported,
its folder becomes the conversation's working folder, and the next message
continues the conversation.
The dialog lists all supported terminal agents. A session of the bot's own agent
resumes natively when that engine supports native continuation; a session of
another agent (or a managed/isolated account without a shared native store) is
imported as its transcript, and the bot's next message starts a new engine
session with that history replayed.

Entry: a bot's sidebar menu → **Import a session…**, in Simple and Advanced
modes. It appears for any bot running on a registered agent driver (`claudeAgent`,
`codex`, `piAgent`, `antigravityAgent`, `museCode`, `deepseekAgent`, `grokAgent`,
`grokBuild`, `hermesAgent`, `opencodeGo`). The dialog lists the CLI's own sessions for each
selected agent, each with its title, folder and time. The header carries an agent
filter, refresh and close; the search, a "history refreshed" line, the count and
a sort (last updated or created) sit above the list. The filter lists all eleven
built-in agents with the bot's own agent chosen first (and both OpenCode and
OpenCode 2 selected together for an OpenCode bot); choosing others shows
their sessions with a line that they will open as a new conversation on this bot. The dialog opens with the newest 250
sessions; the search runs on the server over every session file — id, title,
folder, model, last reply and the whole conversation text through a local FTS5
index — not only the loaded page, and a matched row shows the passage it
matched. Scrolling the list loads older sessions as it nears the end; a session
a conversation already holds is not offered again.

## What it proves

- The Claude list is the CLI's own session files under `<config>/projects`, one
  level deep, newest first: links, files not named after a session id, empty
  files, sessions with no message, sessions another tool opened only to name a
  chat, and sessions a conversation already resumes are left out. A session id
  found in more than one project folder is listed once, with its newest copy.
  Sessions are grouped by their Claude project folder, with the folder's
  session count, and the dialog shows how many of all matching sessions are
  loaded; each row carries the CLI title, the last reply, the model, the
  message count and the folder, and a session whose folder no longer exists is
  marked and cannot be imported.
- The Codex list is the CLI's own rollout files under
  `<CODEX_HOME>/sessions/YYYY/MM/DD` plus the zstd-compressed
  `<CODEX_HOME>/archived_sessions`. A resumed thread continues in another
  rollout file with the same `session_meta` id; those files are one listed
  session, in written order, not several. Duplicate copies of a file are
  listed once, with the active copy preferred. The title is Codex's own
  `session_index.jsonl` `thread_name`, then the first real user message, then
  the folder name. Sessions are grouped by their recorded working folder; a
  session whose folder no longer exists is marked and cannot be imported.
  Codex's developer and system rows and the context it injects as a user
  message are not conversation.
- The search index is FTS5 over title, metadata, and the user and assistant text
  of each session's imported part, split into hot metadata, cold text bodies, and
  negative tombstones. On local non-cloud servers a chained background scheduler
  keeps it warm (recent-12 incremental passes every 20s and a full sweep every 15
  cycles while active, cooperatively budgeted at 5s per pass; shrinking SQLite
  page cache and backing off to a 10-minute full sweep after 5 minutes idle). A
  list request warms the index in the background after answering, and warm
  searches answer immediately from SQLite without blocking on disk resync.
  Entries update incrementally when mtime, size, or per-session sidecar stamp
  changes, and deleted transcripts drop out on full sweeps. Naming-only Claude
  helper sessions stay excluded; oversized sessions (>16 MB Claude / >8 MB Codex)
  index title/preview metadata without reading the full transcript so they stay
  title-searchable and importable. Queries support prefix tokens and hot-title
  substring matches (including camelCase and CJK), snippets mark matched terms,
  sessions another conversation owns are filtered out, and result pages carry an
  `fts:` cursor.
- The Pi list scans `<PI_CODING_AGENT_DIR>/sessions` (up to two levels deep),
  follows Pi's `id`/`parentId` tree to the active branch, respects
  `session_info` renames and `compaction` (`firstKeptEntryId`), pairs `toolCall`
  and `toolResult` rows, and stages an atomic copy into the conversation's own
  `pi-sessions/` directory for native resume so `~/.pi/agent/sessions/` is never
  mutated.
- The Antigravity list scans `<GEMINI_HOME>/{antigravity-cli,antigravity,antigravity-acp}`
  (or a direct store root), enriches summaries from `conversation_summaries.db`,
  filters out subagents (`parent_conversation_id` / `nesting_depth > 0`) and
  `acp-listing-sessions` probes, reads `brain/<uuid>/.system_generated/logs/transcript.jsonl`
  (preferring `transcript_full.jsonl` when present), pairs `PLANNER_RESPONSE.tool_calls`
  with subsequent `GENERIC` outputs, and atomically copies idle `conversations/<id>.db`
  snapshots (refusing copy while a non-empty `-wal` exists) into the bot's
  `antigravity-acp/conversations/` profile directory for native resume.
- The Muse Code list scans `<XDG_DATA_HOME>/muse/sessions` (excluding `subagent`/
  `subagents` folders), optionally enriches titles/models/cwd from
  `session-index.db`, normalizes microsecond `recorded_at` timestamps, and
  extracts user/assistant turns, tool calls, and compaction boundaries.
- The DeepSeek Harness list scans `<DSH_HOME>/sessions/<workspace>/<session-id>/session.v4.jsonl.zstd`
  using an RFC 8878 exact zstd frame splitter (`server/agent-sessions/zstd-frames.ts`)
  so multi-frame concatenated streams decompress completely and edge-frame reads
  skip middle frames during listing; subagent logs are excluded.
- The Grok list scans `<GROK_HOME>/sessions/<encoded-cwd>/<session-id>/`
  (excluding `subagents`), resolves `cwd` from `summary.json`, `.cwd`, or the
  URL-decoded parent folder, coalesces `updates.jsonl` message chunks and tool
  updates (falling back to `chat_history.jsonl`), and resumes natively on
  `grokAgent` while importing as transcript replay on `grokBuild`.
- The Hermes list scans `<HERMES_HOME>/state.db` and sibling named profiles
  under `<HERMES_HOME>/profiles/<name>/state.db` using schema-probed, indexed
  activity queries (zero message-body reads during discovery), follows
  compression-continuation chains and `state_meta` local reset lineages,
  excludes hidden, archived, tool, and delegated subagent rows, strips inline
  base64 images inside SQLite and composite compaction-carrier headers when
  reading previews/transcripts, and resumes natively on `hermesAgent` bots when
  the session lives in the bot's own profile store.
- The OpenCode list scans `<XDG_DATA_HOME>/opencode/` (or `$OPENCODE_DB`) for
  V1 SQLite sessions (`session`/`message`/`part` across `opencode.db` and
  non-beta channel DBs, excluding rows owned by `session_v2` or predating a
  completed `kv['migration.v1-v2']` import) and pre-1.2 legacy `storage/` JSON
  files, preserving case-sensitive Base62 `ses_...` IDs and decoding tool parts
  and compaction summaries.
- The OpenCode 2 list scans `<XDG_DATA_HOME>/opencode/` (`opencode.db`, channel
  DBs `opencode-*.db`, or `$OPENCODE_DB`) for `session_v2` / `session_message`
  and OpenCode 2.4 `session_part` rows (`parent_id IS NULL`, `time_archived IS
  NULL`) using covering-index discovery aggregates and lazy `session_part`
  hydration, resuming natively on `opencodeGo` bots alongside OpenCode V1.
- The OpenClaw list scans `<OPENCLAW_STATE_DIR>/agents/<agentId>/sessions/*.jsonl`
  (merging legacy `~/.clawdbot/agents` beside `~/.openclaw/agents` while
  skipping non-`sessions` subdirs, compaction checkpoints, trajectories, and
  reset/deleted archives), enriches metadata from `sessions.json` while
  excluding subagent/archived/cron rows, resolves OpenClaw's message-graph tree
  with `type: "leaf"` navigation controls and `appendMode: "side"` exclusions
  using adaptive edge windows and zero-allocation Buffer line pre-filtering,
  and imports as cross-agent transcript replay into any eligible bot.
- The filter menu lists all eleven built-in agents as multi-select checkboxes with
  inline **Select all** and **Clear** actions in its header, each agent with its
  own mark.
  The bot's own agent is checked first; checking another combines their sessions
  under the same search and sort (grouping shared folders together and showing
  each row's agent mark) and shows a line saying cross-agent sessions will open
  as a new conversation on this bot. Clearing selection empties the list with a
  quick **Select all** button. A bot whose engine has no registered provider
  shows no import entry.
- A session's creation time is the first timestamp its transcript records,
  falling back to the file's modification time when it records none. Sorting by
  created or by last updated changes the page order and the cursor's key; the
  row shows the time matching the chosen sort. The count and each group's count
  reflect the active search.
- Refresh reloads the first page in place, with the current search and sort;
  the line above the list says when the loaded page last arrived. Returning focus
  or visibility to the dialog triggers a throttled silent refresh when on the
  first page without resetting scroll or showing a loading flash.
- Importing creates a conversation in the session's recorded folder, copies the
  session's user and assistant text and its tool calls (name, input and result)
  into its transcript, and records the source session as that conversation's
  import. A Claude branch follows the last `last-prompt` checkpoint (`cutUuid`
  after a rewind; an explicit empty checkpoint imports nothing), a trailing
  metadata row never becomes the branch, and a checkpoint on a chain with no
  text falls back to the newest branch that has some. A `/cd` relocation moves
  the conversation's folder when the new folder exists. Codex message rows come
  from `event_msg.item_completed` where present and `response_item` otherwise;
  shell commands, file changes, MCP calls, web searches and image views become
  tool activity rows. A Codex thread continued across rollout files is read as
  one conversation.
- A session Claude Code or Codex compacted imports only what follows its latest
  compaction boundary, with a "Context compacted" divider at that point: the
  pre-compaction messages and the engine's internal summary are not copied,
  matching what the resumed CLI still holds in context.
- Titles follow each CLI: Claude Code uses rename (a late `custom-title` row or
  `<id>/custom-title.json`), `ai-title`, a summary, the first real prompt, then
  `agent-name`. Codex uses `session_index.jsonl`, then the first real user
  message, then the folder name. Slash-command, harness-injected and IDE context
  rows do not become the title or user bubbles.
- For a session of the bot's own agent, the next message continues the same
  native session. A Claude bot launches the CLI with
  `--resume <session> --fork-session` in that folder: Claude Code copies the
  session under a new id, so the person's own transcript is never written and
  the cursor moves to the new session. The imported lines are not replayed into
  the prompt because the native session still holds them. A Codex bot that keeps
  a Codex home of its own (a ChatGPT plan account, an
  own-login instance isolated under `providers/codex-own/`, or a configured
  `CODEX_HOME`) gets the selected thread's rollout files atomically decompressed
  and copied there before the conversation is created, then its next turn
  resumes that thread id in the bot's home; the terminal's home is never
  written. A Codex bot on the terminal's own home resumes the thread there, as
  Codex's own `/resume` would.
  If the copy cannot be made, the conversation is still created from the
  imported lines and continues as a new engine session.
- For a session of the other agent, there is no native session to resume, so the
  import records no cursor. The first message replays the imported transcript as
  inline history (the same path a model switch uses) and starts a new session on
  the bot's engine; later messages continue that new session. Tool rows are part
  of the stored conversation, while the inline replay carries the text the
  engine had.
- Imported lines are ordinary chat rows, not a preview: the person's words keep
  the user's bubble, the agent's replies keep the bot's bubble (a long Markdown
  reply included), and its tool calls keep the bot's tool rows, shown under the
  same "Show tool calls" setting. Nothing on a row says it was imported.
- Deleting the conversation before that first message keeps the source
  transcript; a conversation whose first turn already forked is treated like
  any other conversation's own session.
- A second import of the same session is refused with 409.

## Adding a new agent provider

Session discovery, listing, full-text search, counting, import locking, and UI
discovery are driven by `AgentSessionRegistry`:

1. Add `server/agent-sessions/providers/<agent>.ts` implementing
   `AgentSessionProvider<TLocator>` (`id`, `displayName`, `nativeDriverKinds`,
   `isValidSessionId`, `normalizeSessionId`, `resolveSource`, `discover`,
   `readSummary`, `readTranscript`, and optional `isIndexable` /
   `prepareNativeResume`).
2. Register the provider in `server/agent-sessions/providers/built-in.ts`.

Listing, FTS5 search, counting, HTTP routes, refusal messages, per-agent taken
isolation, `GET /api/instances` `sessionImportAgent` discovery, and the sidebar
menu + import dialog pick it up automatically. Adding a custom brand icon in
`src/components/AgentSessionImportDialog.tsx` (`AGENT_ICONS`) is optional.

## Automated checks

```sh
pnpm exec vitest run server/agent-sessions/scheduler.test.ts server/claude-sessions.test.ts server/codex-sessions.test.ts server/agent-session-search.test.ts server/agent-session-wiring.test.ts server/routes/agent-sessions.test.ts server/store.test.ts server/drivers/claude-turns-5.test.ts
pnpm exec vitest run server/agent-session-import-api.test.ts
OMB_UI_E2E=1 pnpm exec vitest run scripts/testing/agent-session-import-ui.e2e.test.ts
```

Where `agent-browser` is an asdf or similar shim, set
`OMB_AGENT_BROWSER_PATH` to the real binary: a shim spawned without a shell can
exit 126 before the preview opens.

`server/codex-sessions.test.ts` seeds current and archived Codex rollouts and
checks the title sidecar, grouping, continued files, tool calls, the
response-only fallback, compaction, counts and the copy into another Codex
home. `server/agent-session-search.test.ts` indexes seeded Claude and Codex
transcripts and checks conversation-text matches, Chinese snippets,
pagination, the taken filter, mtime/size reindexing, deletion, and the
created-time sort; `server/claude-sessions.test.ts` checks the Claude list's
created-time order and its cursor, tool calls with their results, the content
after a compaction boundary with its divider, and that naming-only helper
sessions stay out of the list; the route tests check the `fts:` cursor, the sort
parameter, the metadata fallback when the index cannot answer, a Claude import,
a Codex import with its rollout copy, a cross-agent import that records no
resume cursor, and the refusal for an unsupported agent.
`server/agent-session-wiring.test.ts` checks that the default Claude and Codex
engines are found when `config.json` saves no instance fleet, that a Claude bot
lists the person's Codex sessions, that a managed Codex account lists the
terminal's sessions, and that an engine that is neither is still refused.
`server/agent-session-import-api.test.ts` seeds a Claude transcript and a Codex
rollout in a fixture's homes, finds a word in each only through the index,
imports them over HTTP, reads the conversations back, checks the Codex rollout
copy, and sends a Claude follow-up and asserts the fake CLI's dump: `--resume`
with the seeded session id, `--fork-session`, no `--session-id`, and the
session's folder as the turn's cwd. Against a fixture with the fake Codex
app-server it creates a Codex bot, imports a rollout, sends a follow-up and
asserts the app-server's `thread/resume` carries the imported thread id. A
Codex session imported into a Claude bot starts no `--resume`: the fake CLI's
dump holds the imported user and assistant text in its prompt, proving the
transcript replay.
`scripts/testing/agent-session-import-ui.e2e.test.ts` drives the real
renderer: it opens the bot menu, seeds 506 Claude sessions so the dialog starts
at 250 and loads the rest in two scroll steps, checks there is no "show more"
control and no page arrives while idle, opens the agent filter, checks Claude
Code is checked and Codex is listed, switches to Codex and sees the seeded
Codex session with the cross-agent note, switches back, sorts by creation,
searches a word that only appears inside the assistant's reply through the
index, imports the session, checks the chat shows both imported lines, sends a
message, and asserts the next CLI launch resumes the same session. In the same
fixture it creates a Codex bot, checks that bot's filter lists Claude Code and
Codex with Codex checked, imports the rollout, checks the chat, the copied
rollout in the bot's Codex home and the `chatgpt` resume cursor.

## By hand against a fixture

Start the isolated fixture and keep its printed `dataDir` and URL:

```sh
node --experimental-strip-types scripts/control-omb.ts launch
```

Seed one Claude session, as Claude Code 2.1.332 writes it (a project folder name
is free-form for import; the row's `cwd` is what the conversation uses), and one
Codex session, as Codex 0.167 writes it:

```sh
DATA=/path/from/launch
mkdir -p "$DATA/.claude/projects/terminal-fixture" "$DATA/.codex/sessions/2026/11/30" "$DATA/terminal-project"
cat > "$DATA/.claude/projects/terminal-fixture/11111111-1111-4111-8111-111111111111.jsonl" <<JSONL
{"uuid":"u1","parentUuid":null,"type":"user","cwd":"$DATA/terminal-project","timestamp":"2026-11-30T09:00:00.000Z","message":{"role":"user","content":"Remember the word HERON."}}
{"uuid":"a1","parentUuid":"u1","type":"assistant","cwd":"$DATA/terminal-project","timestamp":"2026-11-30T09:00:01.000Z","message":{"role":"assistant","content":[{"type":"text","text":"I will remember HERON. The passphrase is KINGFISHER."}]}}
{"type":"last-prompt","leafUuid":"a1"}
JSONL
cat > "$DATA/.codex/sessions/2026/11/30/rollout-2026-11-30T09-00-00-22222222-2222-4222-8222-222222222222.jsonl" <<JSONL
{"timestamp":"2026-11-30T09:00:00.000Z","type":"session_meta","payload":{"id":"22222222-2222-4222-8222-222222222222","cwd":"$DATA/terminal-project","timestamp":"2026-11-30T09:00:00.000Z"}}
{"timestamp":"2026-11-30T09:00:00.000Z","type":"turn_context","payload":{"model":"gpt-5.1-codex","cwd":"$DATA/terminal-project"}}
{"timestamp":"2026-11-30T09:00:01.000Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"Remember the word HERON."}]}}}
{"timestamp":"2026-11-30T09:00:02.000Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"a1","content":[{"type":"Text","text":"I will remember HERON. The passphrase is KINGFISHER."}]}}}
JSONL
printf '%s\n' '{"id":"22222222-2222-4222-8222-222222222222","thread_name":"Remember HERON","updated_at":"2026-11-30T09:00:02.000Z"}' > "$DATA/.codex/session_index.jsonl"
```

Create a Claude bot and a Codex bot, list, import, read the conversation and
continue the Claude one:

```sh
URL=http://127.0.0.1:PORT
BOT=$(curl -s -X POST "$URL/api/bots" -H 'content-type: application/json' -d '{"name":"Importer"}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).bot.id))')
CODEX_BOT=$(curl -s -X POST "$URL/api/bots" -H 'content-type: application/json' -d '{"name":"Codex importer","modelSelection":{"instanceId":"chatgpt","model":"gpt-5.1-codex"}}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).bot.id))')
curl -s "$URL/api/bots/$BOT/agent-sessions?agent=claude"
curl -s "$URL/api/bots/$BOT/agent-sessions?agent=codex"
curl -s "$URL/api/bots/$CODEX_BOT/agent-sessions?agent=codex"
curl -s "$URL/api/bots/$BOT/agent-sessions?agent=claude&sort=created"
curl -s "$URL/api/bots/$BOT/agent-sessions?agent=claude&q=KINGFISHER"
THREAD=$(curl -s -X POST "$URL/api/bots/$BOT/agent-sessions/import" -H 'content-type: application/json' -d '{"agent":"claude","sessionId":"11111111-1111-4111-8111-111111111111"}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).task.threadId))')
curl -s -X POST "$URL/api/bots/$CODEX_BOT/agent-sessions/import" -H 'content-type: application/json' -d '{"agent":"codex","sessionId":"22222222-2222-4222-8222-222222222222"}'
curl -s "$URL/api/threads/$THREAD/messages?limit=20"
pnpm control:omb send --bot "$BOT" --task "$THREAD" --text "Which word was it?" --url "$URL"
pnpm control:omb wait --bot "$BOT" --task "$THREAD" --timeout 30 --url "$URL"
```

For the ChatGPT-plan bot above, the Codex import writes only under that
account's own Codex home, never under `$DATA/.codex`; the source rollout stays
as it is. A Codex bot without its own home resumes the thread in `$DATA/.codex`,
as Codex's own `/resume` would.

`sort=created` orders by the transcript's first recorded time; the default is
the file's last write. With `FAKE_CLAUDE_LAUNCHES=<file>` set when launching
the fixture, the file's last `--resume <session id>` entry is the follow-up
turn. `fake-claude-dump.json` is also written by the app's background one-shot
calls, so it is not the launch to read for this.

## What it does not prove

- Any agent outside the eleven registered providers (Claude Code, Codex, Pi,
  Antigravity, Muse Code, DeepSeek Harness, Grok, Hermes, OpenCode, OpenCode 2,
  OpenClaw). A bot whose engine has no registered provider shows no import entry.
- The real Codex CLI's resume lookup of a copied rollout. The import copies the
  thread into the bot's Codex home and records its id; the route tests check the
  copy and the cursor, but the fixture does not run a Codex turn, so the real
  `thread/resume` after that copy is unproven.
- Resuming a Codex thread that was archived at the source. Archived threads are
  listed, decompressed and importable; the copied thread is placed in the
  target home's active sessions, but Codex's own archive state is not rebuilt.
- A Cloud home: importing is refused there, because the session lives on the
  computer that runs the CLI, not on the Cloud.
- A session in another agent account (another `CLAUDE_CONFIG_DIR`, Codex home,
  home directory or WSL distro): a native import reads the home the bot's engine
  uses, and a cross-agent import reads this server process's terminal home;
  neither discovers a third account's home.
- A transcript stored behind a symbolic link inside the session folders: the
  scanners keep to real files, so such a link is not offered.
- Cross-agent replay on every engine: the fixture proves a Claude bot importing
  a Codex session by replaying its transcript; a Codex bot importing a Claude
  Code session uses the same no-cursor path but is not driven end to end. The
  original terminal session is not resumed in either direction, and its tools
  are shown as rows but are not replayed as a live native context.
- The search index's bounds: it holds the text lines of the imported part, up
  to the same 1,000 messages and 4 MB of text as the import, so tool-call input
  and output, thinking blocks, subagent transcripts and anything beyond that
  are not searchable. A Codex rollout group over 8 MB on disk is not indexed.
  A transcript over 64 MB is skipped. The index is derived data; deleting
  `cache/agent-session-search/index.db` rebuilds it from the transcripts.
- Windows path rules and a non-English locale.
