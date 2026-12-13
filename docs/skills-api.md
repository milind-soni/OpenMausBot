# Skills API

The skills library has one HTTP surface. Its routes are served by the same
server as `/api/bots`, on the same origin, but they are **not** reachable with
the access a paired chat device holds: every route here needs the `admin` scope.
A session scoped to `client` (a paired chat device, MausBot) gets `403`, the same
answer it gets for any other `/api` route outside the client allowlist. The
library changes what bots may do, so it takes the scope that may change that.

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
one-of rule below; `403` means the session lacks the `admin` scope; `404` means
the library is off or the skill named in the path does not exist; `409` is a
stale hash on a rename; `422` means the change was rejected for another reason.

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
- `rename` (string) **with** `sha256` (exactly 64 lowercase hex characters —
  uppercase is rejected with `400`): rename it. The hash guards against renaming
  a skill that changed since it was read, but no route in this surface reports
  it: `GET` returns the `SKILL.md` text only, and the list route carries no
  `sha256`. A caller that only has HTTP parses the `GET` body as JSON, encodes
  its `text` field as UTF-8, and hashes those bytes with SHA-256. Hashing the raw
  response body instead hashes the JSON wrapper, so it never matches.

Anything else — two of them, none of them, or a malformed hash — answers `400`.
For `enabled`, `everyBot` and `departments`, `404` means the skill named in the
path does not exist and `422` means the change was rejected for another reason
(an invalid or conflicting value).

`rename` answers `409` in two cases. The skill's `SKILL.md` changed since it was
read, or the skill is gone: both mean read it again before retrying, and a rename
never distinguishes "changed" from "removed". An imported skill also carries a
digest of its auxiliary folder, and `409` comes back when one of those files
changed even though `SKILL.md` and the hash sent are unchanged. `GET` keeps
returning the same `text`, so a read-and-retry does not clear that one: it needs
the skill re-imported, and it is worth reporting the unchanged hash rather than
looping. `422` covers a name that is not a valid skill name, the same name as
before, or one already in the library.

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
