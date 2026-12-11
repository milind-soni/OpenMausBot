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
| App events (connected-app trigger subscriptions) | The definition, switched off | See "App events" below. Switched on in both places, both react to the same event: that is the person's choice, and the result names the ones that are on here |
| Webhooks (inbound addresses) | The definition, switched off, with an address and secret of My Cloud's own | The computer's address is never shared |
| Routines and calls | The definition and finished runs, switched off | See "Schedules" |
| Chat-channel bot tokens, the phone link, the MausBot MCP link | No | The send has never carried them; each place has its own |
| A model on the home network | No | My Cloud cannot reach it |

## App events

When an app event arrives, My Cloud registers it with the connected-apps service under the same connected account, and
then switches its own registration off (`server/app-triggers.ts` `adopt`: create, then disable). The service keeps one
registration per place for the same event at the app, sends an event only to the places whose registration is on, and
queues nothing for one that is off. It changes the event at the app itself only for the last place that holds it. So
the computer goes on collecting as before, and My Cloud is sent nothing until the person switches the event on there.

One moment is not covered: registering an event switches it on at the app. Between My Cloud's two requests its own
registration is on, and an event that is switched off on the computer is on at the app. The second request ends both.

## The connected-apps account

A My Cloud with no connected apps of its own acts as the computer's connected-apps user after a copy (or gets the
person's own project key and user). The two places are then one user to the service: an app disconnected on My Cloud
is disconnected for the computer too, and its app events stop there. This is the one copied kind where something done
on My Cloud changes what the computer can do, and the offer does not say so yet. A My Cloud that already has connected
apps of its own keeps them and stays a user of its own; it is told which of the computer's apps it lacks.

## What else a copy leaves on the computer

- Tables loaded in Data and the Custom approval level.
- A bot that was never used, and a bot that already moved away.
- Whatever the person switched off under "Also on My Cloud" in an earlier version of the app: that bot with its skills,
  memory, files, chats and automations, or that login. A move carries these; a copy does not, and its check does not
  call them missing.
- Which bot is Chief, and what the Chief manages (see "The first time a bot arrives").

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

Nothing of the person's in its data folder: the test hashes every file in it before and after a copy
(`server/cloud-copy.e2e.test.ts`). The computer's own server may rewrite what it keeps for itself while it answers the
copy's questions, as at any other time: which engines it last found (`providers/engine-status.json`) and memory
upkeep's queue. `cloud-send.json` (what was sent, in the app's own folder) and `cloud-copy.json` are written.

## Running it again

A copy adds and updates under the same ids, deletes nothing on My Cloud, and
never writes over what changed there since the last copy. A second run with
nothing changed sends nothing.

Once a part of something was changed on My Cloud, it is My Cloud's own from then on, however often the computer's is
changed afterwards. Every copy leaves it and names the thing in its result. It ends when both sides hold the same again
(changed by hand on either side); from then on a change made only on the computer goes as before. There is no "use
this computer's" choice in the app today, so nothing else ends it.

How: the send keeps, per part, what both sides held when they last agreed (`sent` in `cloud-send.json`). The move
writes a part that differs on both sides into that record as settled, because it happens once. A copy never does: a
settled part would look unchanged on My Cloud to the next copy. It keeps the parts it left by name instead (`theirs`,
`electron/cloud-send-parts.mjs` `settleDiffering`), and both the plan and the copy's check read that. A skill and
1Password are sent whole, so while one part of either is My Cloud's own, none of it goes; what was changed only on
the computer goes once that part is the same on both sides.

`theirs` is the copy's alone. Only a copy's plan rewrites it, so only a copy's plan reads it: a move plans without it
(`electron/cloud-send.mjs` `plan`). Otherwise a part the two sides agreed on again without a copy running, then
changed on the computer, would be held back by a move and settled as My Cloud's, and lost when the computer's copy is
deleted. A part that still differs on both sides at a move is the move's to settle by its own rule, as before.

| | Changed only on the computer | Changed on My Cloud (or on both) |
|---|---|---|
| A part of a bot, a skill, a login, a setting, a 1Password choice | Goes | My Cloud's stays; named in the result of every copy |
| An automation's definition | Goes; its switch on My Cloud is kept | My Cloud's stays; named in the result of every copy |
| Memory | Merged: every fact once | Merged |
| Chats | New rows are added | My Cloud's own rows stay |
| A file | Replaced | Both are kept, the computer's beside My Cloud's; counted in the result |
| An AI key, an MCP server | Not sent again | My Cloud's stays; named in the result when it differs |

### The first time a bot arrives

- The computer's MausBot becomes My Cloud's MausBot only when nobody used the
  one My Cloud made for itself; when My Cloud's own was used it stays, and the
  arriving one is named after the computer. This is the move's rule.
- Which bot is Chief on My Cloud does not change in a copy, on a bot's first arrival or later, with one exception
  below. The copy does not send the Chief's fields (`electron/cloud-send-kinds.mjs` `sendBotFields`; My Cloud acts
  only on the fields it is sent), does not compare them, and does not name the difference. The move still carries them.
- The exception is a My Cloud nobody used yet. The bot it made for itself is its Chief. When the computer's own
  MausBot arrives there for the first time and that Chief was never used (no message from the person, nothing about
  it changed: `server/default-bot.ts` `usedBot`, the test the move uses to archive it), the arriving MausBot becomes
  the Chief and the MausBot, and the unused one is archived as in a move. My Cloud then shows one MausBot, the one
  with the person's chats. My Cloud decides this (`server/cloud-send-kinds.ts` `applyBotFields`,
  `unusedStarterChief`): the copy marks the send as a copy and as a first arrival, and only to a Cloud that says it
  knows the rule (`copyChief` in `server/environment.ts`); an older Cloud is sent no Chief field.
- In every other case the Chief stays: a Chief the person used, a bot the person made Chief there, a MausBot that
  arrives on a later copy, and any bot that is not the computer's MausBot, whatever is Chief on the computer.

Known limits:

- The computer's MausBot is copied only once the person used it. If other bots are copied first and the MausBot
  later, the rule above still applies at the MausBot's first arrival, as long as My Cloud's Chief is still unused.
- A bot, skill, login or automation deleted on My Cloud after a copy is not brought back.
  An MCP server, an AI key or a mailbox deleted there is copied again by the next copy (an MCP server as it is on the
  computer, so switched on when it is on here). The result does not say which.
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
  "Keep this computer's bots on this computer" switch. One journal does not count: a move the Admin paused before it
  sent anything (`phase: "copy", paused: true`, no `frozenAt`, and no pass of this move planned). That computer never
  moved, nothing on it is frozen and nothing was switched on in My Cloud, so it is offered the copy. If the Admin lets
  the move go on again, the journal holds the computer again and a copy under way stops at its next step
  (`electron/one-home.mjs` `moveHolds`). A paused move that did send holds the computer, for two reasons. One that
  froze the computer ran its final pass, which lets go of sign-ins and app events here; a pause lifts the freeze and
  goes back to `phase: "copy"` but keeps `frozenAt`, and `moveHolds` reads that. And every pass of a move, the first
  too, settles what differs on both sides as My Cloud's in the send's record; a copy reading that record would take
  the part as unchanged on My Cloud and write over it at the computer's next change. The journal does not say whether
  a pass ran, so the send keeps when a move last planned (`moved` in `cloud-send.json`, read for the journal's own
  Cloud) and the copy is held when that is not before the journal's start (`electron/one-home-main.mjs`). A record
  written before the send kept this counts as a move's when its last whole pass was a move's or it holds the
  switches only a move records. Not covered: such an older record of a move with no automations, whose last whole
  pass was since replaced by a send from the button or the menu;
- while one bot has moved or is moving to My Cloud or to another place;
- while a server of the person's own is chosen as home;
- while another folder's server runs (a profile or the clean workspace).

The offer does not come up by itself with several accounts signed in, or while
the keep switch is on; the button still works.

The chooser that asked "which bots move" is no longer shown. While the Admin
still lets an account move, a computer with one bot or none still starts the
old move by itself at launch, as before, and is not offered the copy: the offer is held back as soon as the move is
going to start, not only once its journal is written, so the two never show together.

A copy keeps no record of which automations were on here (the move's `on`). A move that runs later switches on in My
Cloud what its own passes recorded and what is on here at its switch (`electron/one-home.mjs` `switchOver`), never
something only a copy once saw switched on.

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
automations. It counts what a copy carries: not a bot switched off under "Also on My Cloud" or removed on My Cloud,
nor that bot's chats and automations, nor an automation switched off by itself (`electron/cloud-copy.mjs`
`countCopy`). A bot nobody used is in neither the count nor the copy, and neither is its greeting: a conversation
is counted only when its bot goes.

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
- Saying in the offer that connected apps are shared, and in the result what was skipped because it was deleted on My
  Cloud and what came back.
- A choice to use this computer's version of something that was changed on My Cloud.
- Whether phone notifications arrive from both places.
- Two computers copying into one My Cloud at the same time do not take turns,
  as two moves do.
- An account switch is not held back while a copy runs; the copy stops instead.
- The offer shows on this computer's page only, not on My Cloud's page.
