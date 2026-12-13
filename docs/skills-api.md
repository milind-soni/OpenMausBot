# Skills API

The skills library has one HTTP surface. Its routes are served by the same
server as `/api/bots`, on the same origin and with the same access rules as the
rest of `/api`.

## Off by default

The routes exist only for accounts where the skills library is switched on. With
the `skillsLibrary` feature flag off (the default — see
[Feature flags](feature-flags.md)) **every** route here answers:

```json
{"error": "skills library is not enabled"}
```

with status `404`. This is deliberate: an off server has no library to describe,
and the per-bot skills route (`GET /api/bots/<id>/skills`) keeps answering as it
always has.

A client that reaches a `404` with that `error` body has found a server without
the library, not a wrong path. There is no separate `/api/skills` path: `GET
/api/skills-library` is the list route, and a request for `/api/skills` answers
`{"error": "no route: GET /api/skills"}` from the router's own fallback.

## Routes

All bodies are JSON. `400` means the request body did not parse or broke the
one-of rule below; `404` means the thing named does not exist (or the library is
off); `422` means it exists but the change was rejected.

### List the library

```sh
curl "http://127.0.0.1:<port>/api/skills-library"
```

```json
{"skills": [{"name": "order-audit", "description": "…", "source": "local-import",
  "enabled": true, "everyBot": false, "departments": [], "tags": [],
  "version": null, "importedAt": "…", "warnings": [],
  "assignedBots": [{"id": "…", "name": "…"}]}]}
```

The list is sorted by `name`. `usage`, `license` and `compatibility` are present
only when they are set. "Skills exist as files on the host" does not mean they
are listed here: the library only owns skills imported into it.

### Read one skill

```sh
curl "http://127.0.0.1:<port>/api/skills-library/order-audit"
```

```json
{"text": "---\nname: order-audit\n…"}
```

`text` is the skill's `SKILL.md` verbatim. `404` with `{"error": "no such
skill"}` when the name is not in the library.

### Import a skill

```sh
curl -X POST "http://127.0.0.1:<port>/api/skills-library" \
  -H "Content-Type: application/json" \
  -d '{"text": "---\nname: order-audit\n…"}'
```

`text` is the whole `SKILL.md`. `201` returns `{"skill": {…}}`. Imported skills
start unapproved, so they are listed but not enabled until a person approves
them. `400` when `text` is missing, empty or not a skill; `422` when the skill
cannot be installed (for example a duplicate name).

### Change one skill

```sh
curl -X PATCH "http://127.0.0.1:<port>/api/skills-library/order-audit" \
  -H "Content-Type: application/json" -d '{"enabled": true}'
```

Send **exactly one** of:

- `enabled` (boolean): approve or disable the skill.
- `everyBot` (boolean): offer it to every bot.
- `departments` (string array): the departments that may use it.
- `rename` (string) **with** `sha256` (64 hex chars): rename it. Read the skill
  first for its hash; a stale hash answers `409` with a "read it again" message.

Anything else — two of them, none of them, or a malformed hash — answers `400`.
`404` when the skill does not exist; `422` when the change is rejected.

### Assign the library to a bot

```sh
curl -X PUT "http://127.0.0.1:<port>/api/bots/<botId>/skills-library" \
  -H "Content-Type: application/json" -d '{"skills": ["order-audit"]}'
```

The list replaces the bot's library assignments; `[]` clears them. Names not in
the library answer `422` and change nothing. `404` for an unknown bot.

### Unassign one skill from a bot

```sh
curl -X DELETE "http://127.0.0.1:<port>/api/bots/<botId>/skills-library/order-audit"
```

`404` when the bot does not have that skill assigned. The skill stays in the
library.

## What is not here

There is no route that reads skills the library does not own — a bot engine's
own skills, project skills, or personal `~/.claude/skills`. Use each bot's
`GET /api/bots/<id>/skills` for what that bot can actually load.
