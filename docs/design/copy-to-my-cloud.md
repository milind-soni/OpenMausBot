# Copy my bots to My Cloud

The desktop app can copy this computer's bots to the person's own Cloud. After a
copy the computer and My Cloud are two independent places. Nothing on the
computer is frozen, handed over, switched off or deleted, and nothing is
switched on in the Cloud.

This is the first step of replacing the one-time move. The move's own code
(`electron/one-home*.mjs`) is not changed here: people who already moved still
need it to stay where they are or to bring their bots home.

## What runs

`electron/cloud-copy.mjs` runs one pass of the existing send
(`electron/cloud-send.mjs`, `reason: "copy"`) and then the existing two-sided
check. If the check finds something missing it runs one more pass and one more
check, then stops and names what is left. A computer that keeps working while it
is copied will often have a newer chat row by then, so the copy does not loop.

The pass is the move's first pass with three differences:

| The move's final pass | A copy |
|---|---|
| Sends an MCP server's own sign-in, then forgets it on the computer | Never sends it, never forgets it. The result names the tools to sign in to on My Cloud |
| Sends app events, then stops collecting them on the computer | Sends them, switched off. The computer goes on collecting its own |
| Switches on in the Cloud what was on at home | Switches nothing on |

It also writes none of the move's state: no journal, no freeze marker, no
"which bots go" answer, no keep switch. It does not lend the computer, hand
over the MCP link, report to the Admin or tell bots that a webhook has a new
address. Its own state is `userData/cloud-copy.json`.

## What a copy carries

- Bots with their settings, picture, skills (their own, imported and library
  skills), memory (merged into My Cloud's, never replacing it) and files.
- Chats, row by row, with their attachments, and each conversation's own
  settings. Rooms that have at least one bot that goes.
- Routines with their finished runs, calls, webhooks and app events. All arrive
  switched off. A webhook gets an address and secret of its own on My Cloud.
- The profile and language settings, what bots learned about the person, and
  team notes.
- Where each bot came from: for a bot a copy brought, My Cloud keeps the
  computer's environment id and name, when a copy first brought it and when one
  last did (`server/cloud-send-lineage.ts`, `<data folder>/cloud-copied.json`,
  read at `GET /api/cloud-send/copied`). A bot My Cloud already had under the
  same id is not marked. Nothing decides anything by it yet. It is there so a
  later step can say "also on this computer, copied on …", and tell a copy from
  a bot of another computer that only shares the id. A Cloud too old to have
  the route keeps nothing and the copy goes on.

## Credentials and connections, kind by kind

The rule: a secret that is only read may be in two places. Anything that makes
two places listen on one outside identity is not copied switched on.

| Kind | Copied | Why |
|---|---|---|
| Saved logins (site, username, password, one-time-code seed) | Yes | Read on demand |
| Saved Vault secrets | Yes | Read on demand |
| 1Password token with its vault and item choices | Yes | Read on demand |
| The person's own AI keys | Yes, unless My Cloud has one for that provider | Read on demand |
| MCP server: its definition, keys, header tokens, OAuth client secret | Yes, unless My Cloud has a server of that name | Started on demand; nothing listens |
| MCP server's own sign-in (access and refresh tokens) | No | The refresh token is spent on use, so only one place can hold it. The result names the tools to sign in to on My Cloud |
| MCP server whose program, files or address are the computer's | Marked "runs on this computer" | My Cloud never starts it |
| Mailboxes with their passwords | Yes, unless My Cloud has that address | Mail is read and sent when a bot asks; nothing polls the inbox |
| Connected-apps account | Yes: My Cloud acts as the same connected-apps user (or gets the person's own project key) | An account is not a listener |
| App events (connected-app trigger subscriptions) | The definition, switched off | My Cloud asks the connected-apps service for nothing until the person switches one on there. Switched on in both places, both react to the same event: that is the person's choice, and the result names the ones that are on here |
| Webhooks (inbound addresses) | The definition, switched off, with an address and secret of My Cloud's own | The computer's address is never shared |
| Routines and calls | The definition and finished runs, switched off | See "Schedules" |
| Chat-channel bot tokens, the phone link, the MausBot MCP link | No | The send has never carried them; each place has its own |
| A model on the home network | No | My Cloud cannot reach it |

## What else a copy leaves on the computer

- Tables loaded in Data and the Custom approval level.
- A bot that was never used, and a bot that already moved away.

## Schedules

An automation arrives without the computer's schedule state: a routine or call
with no next run, no last-run time and no cursor, a webhook with an empty
ledger, an app event with a fresh cursor. A routine's finished runs arrive as
history only. Switched on on My Cloud, a routine's next run is the next one
from that moment; nothing is run or marked missed for the time before
(`server/cloud-copy.e2e.test.ts`).

## While the computer keeps working

A copy does not wait for the computer to be idle and does not freeze it. Each
thing is consistent by itself instead:

- a conversation a bot is answering in waits whole; it is named in the result
  and goes with the next copy;
- only a routine's finished runs go;
- chats go row by row by id, so rows written during the copy are simply not
  there yet;
- the check then compares both sides, one more pass sends what changed
  meanwhile, and what is still missing is named.

A file a bot is writing during the copy can arrive half-written. The next copy
replaces it, unless it was changed on My Cloud in between (then both versions
are kept).

## Folders named inside bots

Bots' files live inside the data folder, so they arrive at the same place under
My Cloud's. Where a routine, call, webhook or app event names the computer's
data folder in its text or path fields, My Cloud's folder is written in its
place on arrival. A path outside the data folder (a project on the computer's
disk) is carried as written and does not exist on My Cloud; a prompt that
names it still names it. Nothing breaks on arrival, so nothing is changed here.

## What a copy changes on the computer

Nothing in its data folder. `cloud-send.json` (what was sent, in the app's own
folder) and `cloud-copy.json` are written.

## Running it again

A copy adds and updates under the same ids, deletes nothing on My Cloud, and
never writes over what changed there since the last copy. A second run with
nothing changed sends nothing.

| | Changed only on the computer | Changed on My Cloud (or on both) |
|---|---|---|
| A part of a bot, a skill, a login, a setting | Goes | My Cloud's stays; named in the result |
| An automation's definition | Goes; its switch on My Cloud is kept | My Cloud's stays |
| Memory | Merged: every fact once | Merged |
| Chats | New rows are added | My Cloud's own rows stay |
| A file | Replaced | Both are kept, the computer's beside My Cloud's; counted in the result |
| An AI key, an MCP server | Not sent again | My Cloud's stays; named in the result when it differs |

The first time a bot arrives, My Cloud treats it as the move does:

- the computer's MausBot becomes My Cloud's MausBot only when nobody used the
  one My Cloud made for itself, which is then archived (not deleted); when My
  Cloud's own was used it stays, and the arriving one is named after the
  computer;
- the computer's Chief becomes My Cloud's Chief, unless My Cloud keeps its own
  MausBot as above.

Known limits:

- The Chief rule above can take the Chief role from a bot the person made Chief
  on My Cloud before the first copy.

- A bot, skill or login deleted on My Cloud after a copy is not brought back.
  An automation, an MCP server, an AI key or a mailbox deleted there is copied
  again by the next copy.
- A key or MCP server changed on the computer after the first copy does not
  reach My Cloud; change it there too.

A failure leaves both sides as they were plus what already arrived. Pressing
the button again goes on from there. A copy the app was closed during is said
as stopped at the next launch; it does not resume by itself.

A copy can grow My Cloud's disk within its plan when the files need room, as
the move does.

## Who is offered it

Someone with a My Cloud that is ready and has not ended, on this computer's own
page, whatever the Admin says about moves. (A Cloud home says it takes these
routes by itself, `server/environment.ts`; the Admin's word about moves only
ever decided whether the computer started one.) The offer comes up once per account.
"Not now" is kept; the button in Settings → Import & export → Copy to My Cloud
still works.

Not offered, and the button is not shown:

- with a move journal in any phase (copying, frozen, moved, on its way home,
  back). These people see what they see today: the move's own line and the
  "Keep this computer's bots on this computer" switch;
- while one bot has moved or is moving to My Cloud or to another place;
- while a server of the person's own is chosen as home;
- while another folder's server runs (a profile or the clean workspace).

The offer does not come up by itself with several accounts signed in, or while
the keep switch is on; the button still works.

The chooser that asked "which bots move" is no longer shown. While the Admin
still lets an account move, a computer with one bot or none still starts the
old move by itself at launch, as before, and is then not offered the copy.

## The same bot in two places

After a copy every bot exists on both sides with the same id and the same name.

- **One list ("This computer and My Cloud together").** Rows of the other place
  are keyed by place and id, so the two never collide. With it on, each copied
  bot is listed twice, once per place. Nothing breaks; it is not pleasant.
- **Bot link.** `server/bot-link/both-places.ts` refuses to pick between a bot
  here and a bot of the same name there: the asking bot is told both ids and
  sends again by id. After a copy every by-name hand-off between the two places
  takes that extra step. It still arrives.
- **"Lives on".** Each row says the place it is in. A copied bot has no
  "moved to" mark, so nothing claims it lives only on My Cloud.
- **A different bot of the same name already on My Cloud.** The arriving one is
  named after the computer, as in the move.

None of these loses data, so none is changed here.

## Before it starts

The offer says in one line what would go now: how many bots, chats and
automations.

## Left for later

- Copy to this computer.
- People who already moved: thawing frozen computers, and offering them the
  copy.
- Removing the move.
- A rule for same-name bots in bot link, an MCP link per place, clearer place
  labels, and one row for a bot that is in both places.
- Using what My Cloud keeps about where a bot came from: showing "also on this
  computer", and refusing to treat a bot of another computer that shares an id
  (two computers' default bots, say) as the same bot. Today a second computer
  copying a bot with the same id updates the first one's copy by the rules
  above. My Cloud's record names only the computer that brought the bot, so the
  later step can tell.
- Bots that reached My Cloud by the older "Send" before this have no record.
- Whether phone notifications arrive from both places.
- Two computers copying into one My Cloud at the same time do not take turns,
  as two moves do.
- An account switch is not held back while a copy runs; the copy stops instead.
- The offer shows on this computer's page only, not on My Cloud's page.
