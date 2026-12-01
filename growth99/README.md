# Growth99 customizations

This repository is a fork of [milind-soni/OpenMausBot](https://github.com/milind-soni/OpenMausBot) ("upstream").
Everything Growth99 adds lives in this `growth99/` folder. Upstream files change only where a feature must be
plugged in, and each such place is a short hook marked with a `growth99:` comment and listed in
[CUSTOMIZATIONS.md](CUSTOMIZATIONS.md). This keeps upstream merges small and predictable.

**Coding agents and developers: read this file before changing anything in this repository.**

## Rules

1. **New code goes in `growth99/`.** Server code in `growth99/server/`, UI code in `growth99/src/`, tests next to
   the code they test (`*.test.ts`, `*.e2e.test.ts`).
2. **Touch upstream files only to add a hook.** A hook is one import plus one call or one JSX line, marked with a
   `// growth99:` (or `{/* growth99: … */}`) comment. Put the logic in `growth99/`, never in the upstream file.
3. **List every upstream file you touch in [CUSTOMIZATIONS.md](CUSTOMIZATIONS.md)**, in the same commit, with what the
   hook does. That list is the checklist for every upstream merge.
4. **Server features register in `growth99/server/index.ts`** (`installGrowth99`). `server/index.ts` calls it once;
   do not add more lines there. New routes go under `/api/growth99/…`. They are admin-only unless you add them to
   upstream's `CLIENT_ALLOW` (`server/request-auth.ts`), which is an upstream edit and needs a CUSTOMIZATIONS.md row.
5. **Data goes in `<data dir>/growth99/`** (for example `~/.openmausbot/growth99/`), never in upstream's files.
6. **UI text is plain English in the component**, not in `src/locales/`. Upstream changes its locale files often,
   and adding keys there would cause merge conflicts.
7. **Build on upstream's mechanisms instead of replacing them.** Example: department access writes each bot's
   existing `visibility` field, so every upstream access check keeps working without being edited.
8. Upstream's own guidance still applies: [AGENTS.md](../AGENTS.md) (comment style), [DESIGN.md](../DESIGN.md) (UI) and
   [docs/verification/README.md](../docs/verification/README.md) (never test against live data).

## Features

### Department access (roles)

Admins open **Settings → People → Department access**. There they:

- create **roles**: a name and a list of people (email addresses, or `@domain` for everyone at a domain);
- give each **department** (sidebar section; "General" is the bots with no department) to one or more roles.

The bots in a department given to roles are visible only to the people in those roles, and to admins. Departments
left on **Everyone** behave exactly as upstream. Example: the DevOps department given to the DevOps role, and the
Infra department to the Infra role; DevOps people never see Infra's bots, and the reverse.

How it works:

- The policy is saved in `<data dir>/growth99/department-access.json` (mode 600).
- `growth99/server/department-access/service.ts` turns it into each bot's upstream `visibility` field
  (`{ people: [...] }`). Upstream then hides those bots from everyone else in the bot list, threads, live updates,
  search, rooms, routines, webhooks and files, and stops bots with different audiences from handing work to each
  other or sharing a room. See "Who can see a bot" in [docs/self-hosting.md](../docs/self-hosting.md).
- It reacts to store changes. A new bot, a bot moved between departments, a renamed department, or a role whose
  members change are all applied at once.
- Before restricting a bot, it records the bot's previous visibility. Setting the department back to **Everyone**
  restores what each bot had.
- It fails closed. A role deleted from a department leaves it admins only, never everyone. A damaged policy file
  leaves every bot as it is and refuses edits until the file is fixed.
- Each change is a row in **Settings → Activity** (`department-access.*`).
- It is off on a Team Cloud, which has its own per-person sharing.

Limits:

- A bot in a restricted department ignores its own **Bot settings → Who can see it**. The department wins, and the
  next sync puts it back.
- Admins (`signIn.admins`, `OMB_SIGNIN_EMAILS`) always see every bot. Give department-only people the **member**
  role in Settings → People.
- People who signed in with a pairing code have no email address, so they only see departments left on Everyone.
- A newly created bot can show for a moment to everyone before the restriction lands, usually milliseconds. Its
  conversation is still empty at that point.

HTTP API (admin session, or the owner on the server's own machine):

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/growth99/department-access` | | `{ roles, departments: [{ name, roles \| null, bots }], people, error }` |
| `POST /api/growth99/department-access/roles` | `{ name, members? }` | `201 { value: role, roles, departments }` |
| `PATCH /api/growth99/department-access/roles/<id>` | `{ name?, members? }` | `200 { value: role, … }` |
| `DELETE /api/growth99/department-access/roles/<id>` | | `200` |
| `PUT /api/growth99/department-access/departments` | `{ department, roles: [ids] \| null }` | `200`; `null` means Everyone |

Code: `growth99/server/department-access/` (`policy.ts` is the pure logic, `service.ts` applies it, `routes.ts` is
the HTTP API) and `growth99/src/DepartmentAccessCard.tsx` (the settings card).

### Using bots from your own application (Bot API)

Nothing to add here: upstream already has a per-bot HTTP API, documented in [docs/bot-api.md](../docs/bot-api.md).
An admin turns it on in **Bot settings → Advanced: Access → Bot API → Let apps talk to this bot**, copies the key, and
calls:

```sh
curl -X POST "https://<your server>/hooks/api/bots/<botId>/messages" \
  -H "Authorization: Bearer <key>" -H "Content-Type: application/json" \
  -d '{"message": "Hello"}'
```

## Testing

```sh
pnpm exec vitest run growth99          # unit and end-to-end tests of the customizations
pnpm exec tsc -p tsconfig.server.json  # server typecheck (includes growth99/server)
pnpm exec tsc -b                       # app typecheck (includes growth99/src)
pnpm exec oxlint --deny-warnings growth99
```

`department-access.e2e.test.ts` starts a real server in a temporary folder, with an admin and two members, and
checks what each one sees.

## Taking upstream changes

See [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md).
