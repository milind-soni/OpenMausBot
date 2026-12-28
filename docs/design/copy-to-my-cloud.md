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
(changed by hand on either side, and seen so by any look, send or copy), or when a move wrote this computer's there; from
then on a change made only on the computer goes as before. There is no "use
this computer's" choice in the app today, so nothing else ends it.

### The rule a copy writes by

**A copy writes over a part My Cloud holds only when the record proves that what My Cloud holds there is exactly what
this computer last put there, or what both sides were last seen holding alike.** Everything else on My Cloud stays, and
the thing is named in the copy's result.

The proof is one field per part in `cloud-send.json` (`proof[key][part]`: My Cloud's hash of the part). Two functions
write it and nothing else does (`electron/cloud-send-parts.mjs`):

- `prove`: a send wrote the part, and My Cloud answered with what it holds now.
- `agree`: a plan found both sides holding the same in that part.

A write is proof only of what this computer put there. A move that keeps My Cloud's definition of a routine sends
that definition back to My Cloud with this computer's runs; that write proves nothing about the definition
(`electron/cloud-send.mjs` `remember`).

One function reads it, `guardCopy`, and it is the first thing a copy's plan passes through (`settleDiffering`), before
any row can be written. A part without proof, or whose proof is not what My Cloud holds now, is taken out of the row
and kept by name (`theirs`), like any part changed there. A kind that is sent whole (a skill, a login, a secret,
1Password, an automation's definition) goes only when every part of it passes.

Why a rule of its own: three times the copy read a record the move also writes, and each time a part the move had
"settled" looked unchanged on My Cloud and was written over. The pair the send keeps per part (`sent`: this
computer's hash and My Cloud's when they last agreed) cannot serve as proof. A move writes a pair for a part it left
as My Cloud's; a login, a secret and 1Password write one on first contact without being able to compare the two
sides; and a real pair often has unequal halves (measured: a bot's access, a saved login, the 1Password token, a
routine's runs). So `sent` still says what changed on which side, and `proof` alone says what a copy may write over.

No part goes without proof, not even of a bot a send of this computer made there and did not finish filling.

- **Made narrow.** A copy asks My Cloud to make a bot with `copied` (`server/routes/bots-create.ts`): My Cloud makes it
  archived and at Ask, the narrowest access, whatever its own defaults, and keeps what it made it with, part by part
  (`server/cloud-copy-made.ts`, `<data folder>/cloud-copy-made.json`). The copy's fields then raise it to the computer's
  access, never wider, and show it; while a field waits to go (My Cloud answered 408, 429 or 5xx) it stays archived. An
  older Cloud ignores `copied` and still makes it at Ask.
- **Proved as made.** Right after `POST /api/bots` the send reads the bot back (`GET /api/cloud-send?item=bot:<id>&move=1`,
  answered for a bot nobody used too, with `made` when My Cloud kept it) and proves what it was made with
  (`electron/cloud-send-made.mjs` `madeAs`, through `prove`).
- **Completed later.** Before a copy plans, each bot this computer's record shows it made there and not all proved is
  read back once (`completeMade`). With My Cloud's record of what it made it with, the fields nobody changed there since
  are proved and go, and the bot is shown; one changed there stays and is named; one deleted there stays deleted (the
  bot reads as removed there). A bot My Cloud leaves out of its summary is planned like any bot on both sides, so it is
  completed too. So a copy cut during `POST /api/bots` or before the read-back, the app killed included, is completed by
  the next copy.
- **Older Cloud.** One that neither reads back an unused bot nor keeps what it made gives no proof: those fields are left
  and named, never written blind, and the bot stays at Ask.

An empty part is not an exception either: emptied on My Cloud, it is My Cloud's.

### What a summary does not say

What a summary does not let this computer read is never taken for "My Cloud has none" (`parseSendSummary`). An item of a
known kind whose key or parts cannot be read marks its kind `unread`; one read without some of its parts is `garbled`.
A copy then holds back, and names with "My Cloud did not say whether it has this already.", every new item of that kind,
every login (My Cloud saves over any login of the account) and the garbled item (`holdUnsaid`); something sent before
and gone from such a summary is neither read as removed there nor sent, with what belongs to it (`unsaid`). A login's
key is read up to 1024 characters after its site, more than a username (512) and a host can make. The other answers a
copy reads, audited the same way:

| Answer | What it drops | Why that is safe |
|---|---|---|
| `GET /api/cloud-send` | unreadable keys, parts, items past 200,000 | `unread`, `garbled` and `unsaid` above |
| `GET /api/cloud-connections` | unreadable connections, past 200 | a key goes only to a Cloud that lists which keys it holds (`heldKeys`, an empty list too) and lists none it cannot read (`unsaidKeys`); otherwise it is held and named ("My Cloud needs an update…", or "did not say"). An MCP server or a mailbox My Cloud holds is refused or kept by My Cloud itself |
| `GET /api/bots` | nothing | a bot the summary leaves out is looked up here |
| `GET /api/cloud-send/files` | unreadable paths | a file is sent `new` only where My Cloud holds none; My Cloud refuses an existing path and the copy keeps its file beside |
| `GET /api/cloud-send/chats` | unreadable conversations | settings go only to a conversation it lists; rows are added by id |
| `GET /api/cloud-send/kind` | a skill it cannot read (404) | `absent`, refused by My Cloud |

### What My Cloud's own save would write over

### What My Cloud's own save would write over

Some of My Cloud's creates save over something they find, matched more widely than the copy's key, or find something
My Cloud's summary leaves out. A copy checks before such a write:

- **A login.** My Cloud saves a login over any login of the same account (`server/vault-store.ts` `sameAccount`: site and
  username, and either both are for any host or their hosts overlap), while the key carries the host only when the login
  is kept to it. In a copy a login goes only while My Cloud lists no other login of its site and username
  (`electron/cloud-send-parts.mjs` `holdSameAccount`), whether this computer's is new there or already there under its
  own key (two can become one account there later, as their hosts grow). Otherwise it is My Cloud's own: left, and named
  among what was different on My Cloud; the check does not call it missing. Another login of the account that is this
  computer's own, as this computer last put it there, stands in nobody's way: two logins here of one account both go,
  and the copy says so once. Two logins of one site and username kept to different hosts that never overlap are held
  when one is My Cloud's own: the summary does not show the hosts. Logins, secrets and 1Password whose fingerprints match
  on both sides (the copy's check) are agreement, as for any part both hold alike, so one saved alike on both sides
  before the first copy is not held when it changes here (`agreeSecrets`).
- **An automation, an imported or a library skill.** My Cloud takes it under its id or name whether or not it holds one,
  and its summary leaves out some it holds (an automation of a bot it does not list, a skill it cannot read). A copy sends
  one it takes for new only after asking My Cloud for that id (`GET /api/cloud-send/kind`) and with `absent`, which My
  Cloud refuses with 409 when it holds anything under it (`server/cloud-send-kinds.ts` `holds`). Either way it is left
  and named. An older Cloud ignores `absent`; it is still asked first, which finds an automation but not a skill it
  cannot read.
- **A key.** A copy sends no key for a provider My Cloud has one for, also one My Cloud does not list because its model
  address stays there (`heldKeys` in `GET /api/cloud-connections`). An older Cloud does not say: it is sent no key, and
  each is named as needing My Cloud to update.

Every write a copy makes, and what stands between it and My Cloud's own:

| Write | Route | What it can replace | Guard |
|---|---|---|---|
| A bot's fields | `PATCH /api/bots/:id`, `PUT /api/cloud-send/kind` | The parts in its row | `guardCopy`, part by part |
| A setting | `PATCH /api/config` | The parts in its row | `guardCopy`, part by part |
| A skill, library skill | skills routes | The whole skill | `guardCopy`, all parts or none |
| A login | `POST /api/logins` | Any login of the same account, whatever its key | `guardCopy`; none while My Cloud lists another of its account (`holdSameAccount`) |
| A secret, 1Password | vault and 1Password routes | The whole item | `guardCopy`, all parts or none |
| An automation's definition, an imported or library skill | `PUT /api/cloud-send/kind` | The one of its id or name, listed or not; an automation's switch is kept | `guardCopy`; one taken for new is asked for first and sent with `absent`; runs are only added |
| A new bot | `POST /api/bots` | Nothing: refused when the id is there | The list of bots is asked first (below); read back right after |
| Memory | memory route | Nothing: merged, every fact once | Adds only |
| Chats, attachments | chats routes | Nothing: rows are added by id; a conversation's rows interleave by time, so the reply shown last can change | Adds only |
| A file | files route | Only this computer's own earlier copy: a file is replaced when My Cloud holds exactly the bytes this computer last wrote there (`expect`); a different one is kept beside | My Cloud compares before it writes |
| An AI key | `PATCH /api/config` | That provider's key | Not sent while My Cloud has one, listed or not (`heldKeys`), nor to a Cloud that cannot say |
| An MCP server, a mailbox | their routes | Nothing: an MCP server of that name or a mailbox of that address is kept | Sent only when absent; My Cloud refuses or keeps its own |
| The connected-apps account | connected-apps route | Nothing while My Cloud has connected apps of its own | My Cloud decides |
| A conversation's settings | chats settings route | Nothing: only settings the conversation lacks | A copy sends each setting once (`settings` in `cloud-send.json`), so one cleared there stays cleared |
| 1Password's item and vault choices | 1Password routes | Choices a token disconnected on My Cloud left behind, when no 1Password is connected there | None: they belong to no connected token, and the token that arrives brings its own. My Cloud says how many it held (`had`), and the result says they were replaced |
| Where a bot came from | lineage | Its own record | Not the person's data |

What the copy and the move share in the record, and who may rely on what:

| Field | Written by | A copy reads it as |
|---|---|---|
| `sent` | Both | What changed on which side. Never as leave to write |
| `proof` | `prove`, `agree` | The only leave to write over a part |
| `theirs` | A copy's plan, and a copy holding back what My Cloud's own save would write over (`holdRow`); cleared by any plan that finds both sides the same (`agree`) and by a write of this computer's that My Cloud confirmed, a move's too (`prove`) | Parts to leave and name. A move plans without it |
| `off` | Both | "You" (the person kept it here): honoured. "Removed": only for something My Cloud does not hold (below) |
| `created`, `creating` | Both | A bot this send made, whose fields are planned as on My Cloud's defaults; never leave to write (it is read back for proof); a refused creation clears `creating` |
| `settings` | A copy | Each conversation's settings it sent or found there: sent once |
| `twins` | A copy | The accounts it said this computer has two logins for: said once |
| `brought` | A copy | Bots to tell My Cloud it brought |
| `moved`, `on` | A move | Whether a move planned; never as proof |
| `chats`, `files` | Both | Cursors: what is left to add |

A record written before this rule is read once (`electron/cloud-send-state.mjs` `seedProof`). A pair whose halves are
the same was an agreement, and is proof. Where no move ever planned, the other pairs of the kinds whose two sides
hash alike came from this computer's own sends, and are proof too. After a move they may be parts the move settled,
and a login, a secret and 1Password may have been on both sides before the first send: those get no proof, so a copy
leaves them and names them when they change here, until both sides hold the same.

The rule is checked from outside the send (`electron/cloud-send-invariant.node-test.mjs`): a model of the two sides
keeps its own account of what this computer last put in each part of My Cloud, never reading the send's record, and
runs random sequences of edits on both sides, emptied parts, removals, looks, sends, copies, moves and restarts with
the move's journal gone (what the keep switch leaves). Its My Cloud saves as the real one does: a login over the same
account under its other key, an automation or skill over the one of its id even when unlisted, and a new bot unlisted
until used or told it was brought. Calls fail at random (408, 429, 503, no answer before or after My Cloud acted) and the
app is killed mid-send, starting again from what it saved; an older Cloud that neither reads back an unused bot nor
refuses `absent` runs too. Two copies in a row with nothing failing and nothing of My Cloud's in the way must bring
everything across, so a copy that holds back everything fails it. The model has no hold at all: a copy may follow a move at any
point. After every step it asserts that no copy replaced a part My Cloud's side owned, that nothing My Cloud holds is
marked removed, that a move still carried everything only this computer changed, and that every write was one it can
account for. A second run has only a bot and its routine, with moves as likely as copies. 300 seeds of each run in
CI (100 against the older Cloud); `OMB_INVARIANT_SEEDS=1-6000` runs more. The model holds a bot, a setting, a webhook, a
routine (definition and runs), a library skill and a login under either of its keys. It does not hold a bot's own
skill, a secret, 1Password, memory, chats or files. The same file names the cases by hand: a login of an account My
Cloud holds under another key, a field refused on a bot's first arrival then changed there, the app killed between
making a bot and filling it, an automation or skill My Cloud holds unlisted. `server/cloud-copy-own.e2e.test.ts` runs
the login and the refused field on two real servers.

### A bot My Cloud holds is never "removed"

My Cloud's summary leaves out a bot nobody used there. A bot that arrives with only its greeting is such a bot until
its chats or automations arrive, so its absence from the summary once read as "removed on My Cloud": the bot was
never sent again, its automations never went, the copy's check passed, and a later move skipped them too.

- The computer no longer takes absence for removal. Every bot of its own that the summary lacks is looked up in My
  Cloud's list of bots (`electron/cloud-send.mjs` `unlisted`); one that is there is planned as on both sides. A
  "removed" mark for something My Cloud holds is dropped, also one an earlier build wrote.
- My Cloud keeps a bot a copy brought in its summary whether or not it was used (`server/cloud-send.ts` `brought`).
- The check does not trust a "removed" mark for something in My Cloud's own manifest
  (`electron/cloud-send-check.mjs`), so an automation whose bot arrived and which itself did not is reported.
- An automation of a bot the copy is adding goes on the pass after the one that made the bot; the copy runs the pass
  and the check again until nothing is left to add.

| | Changed only on the computer | Changed on My Cloud (or on both) |
|---|---|---|
| A part of a bot, a skill, a login, a setting, a 1Password choice | Goes | My Cloud's stays; named in the result of every copy |
| An automation's definition | Goes; its switch on My Cloud is kept | My Cloud's stays; named in the result of every copy |
| Memory | Merged: every fact once | Merged |
| Chats | New rows are added | My Cloud's own rows stay |
| A file | Replaced | Both are kept, the computer's beside My Cloud's; counted in the result |
| An AI key, an MCP server | Not sent again | My Cloud's stays; named in the result when it differs |

### The first time a bot arrives

- In a copy, My Cloud's own MausBot and its Chief change in one case only, below. Otherwise the arriving MausBot is
  an ordinary bot there, named after the computer, and My Cloud's own stays what it is, used or not
  (`server/default-bot.ts` `takeArrivingDefaultBot`). The move keeps its own rule: there the arriving MausBot becomes
  My Cloud's MausBot whenever nobody used the one My Cloud made.
- Which bot is Chief on My Cloud does not change in a copy, on a bot's first arrival or later, with one exception
  below. The copy does not send the Chief's fields (`electron/cloud-send-kinds.mjs` `sendBotFields`; My Cloud acts
  only on the fields it is sent), does not compare them, and does not name the difference. The move still carries them.
- The exception is a My Cloud where nothing at all was ever done. When the computer's own MausBot arrives there for
  the first time, it becomes the Chief and the MausBot, and the one My Cloud made for itself is archived as in a
  move. My Cloud then shows one MausBot, the one with the person's chats. My Cloud decides this
  (`server/cloud-send-kinds.ts` `placeUntouched`), and only a Cloud that says it knows the rule is asked (`copyChief`
  in `server/environment.ts`). An older Cloud is sent nothing at all (see "Before it starts").
- Anything done on My Cloud counts as use, and the Chief stays: the starter was written to, renamed or otherwise
  changed (its look, voice, approval, tools, memory or habits differ from how a MausBot is made: `asMade`), has memory
  or a second conversation; the copy found a login, a secret, 1Password, a skill, a key, an MCP server, a mailbox, an
  app the person connected or a profile filled in there before it sent anything (`owned`; the connected-apps account a
  Cloud comes with does not count); there is a room; there is a routine (other than the watch My Cloud made, unchanged), a
  call, a webhook or an app event; or there is any other bot that this copy did not bring, or one it brought that the
  person has chats with there. The copy names the bots it made in the pass under way (`bringing`), and My Cloud adds
  the ones its own record says a copy brought; their chats and automations arrive after their fields, so in a first
  copy they do not count as use.
- In every other case the Chief stays too: a bot the person made Chief there, and any bot that is not the computer's
  MausBot, whatever is Chief on the computer.

Known limits:

- The computer's MausBot is copied only once the person used it. If other bots were copied first and the MausBot
  arrives on a later copy, their chats and automations are on My Cloud by then, so it counts as in use: My Cloud's
  own MausBot stays the MausBot and the Chief, and the arriving one is named after the computer.
- A Cloud that copied before it knew the rule also keeps both.
- So does a first copy in which the MausBot's fields did not arrive but other bots' chats did: by the next copy My
  Cloud counts as in use.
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
  switches only a move records. This hold is not what keeps My Cloud's changes safe: the copy rule above does,
  whatever the journal says and after it is gone. A move that waits shows no line of its own, so in this one case
  the row in Settings is shown with its button off and one sentence: a move started and is on hold, and turning on
  "Keep this computer's bots on this computer" lets the copy run. That switch clears a journal that never switched;
  the copy that follows leaves whatever the move settled as My Cloud's and names it. A paused move of another account
  holds no copy to the account signed in now at all: the copy never reads that Cloud's record, and the pause lifted any
  freeze. Nowhere is the button shown off without its reason beside it: with nothing to say, Settings keeps the last
  outcome and shows no button;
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

The offer says in one line what this copy would bring: how many bots, chats and automations. On a later copy that is
only what is new: a bot or automation My Cloud does not have from this computer yet, and a conversation with rows
that have not gone (`electron/cloud-copy.mjs` `countCopy`, from the send's own record, with no request to My Cloud).
It leaves out a bot switched off under "Also on My Cloud", with its chats and automations, and an automation switched
off by itself. A bot nobody used is in neither the count nor the copy, and neither is its greeting, unless an
automation names it (a routine among its bots, a call it is in, its own webhook or app event; not the watch as made):
then the bot, its greeting and the automation are counted and go (`server/cloud-send-kinds.ts` `automatedBot`, which a
move reads the same way). With nothing new the line is not
shown; changes to things already there still go.

A copy first asks My Cloud whether it knows a copy (`copyChief` in `/.well-known/openmausbot/environment`), before it
reads or records anything. Every release before copies (v0.1.201 to v0.1.206) answers `move: 1` without it and drops
`copy`, `first` and `bringing` from what it is sent, so it would take a copy for a move: this computer's MausBot would
become its MausBot while the starter stayed Chief and shown, two MausBots for good. Such a Cloud is sent nothing, and
the copy says "My Cloud needs an update before it can receive bots from this computer. It updates by itself; try again
later." The copy after My Cloud updated is a first copy (`electron/cloud-send.mjs` `assertTakesMove`).

The offer comes up only once My Cloud says it knows a copy. The app reads My Cloud's public description for that, as
background work, signed out, only when the offer would come up otherwise, and never while the Admin says My Cloud sleeps
(that would start it): asleep or not answering, the offer waits. A copy that stops before it wrote anything to My Cloud
(refused as too old, or not reached) is not kept as the person's answer, so the offer comes back by itself; "Not now"
stays as it was, and a copy that began writing stays the answer (`electron/cloud-copy.mjs` `start`).

A copy that stops never shows an error's own text: My Cloud not answering (no answer, a timeout, a gateway error)
reads "My Cloud can't be reached right now. Try again in a moment."; a sentence of the app's stays as it is; anything
else reads "The copy to My Cloud stopped. Try again." (`electron/cloud-copy.mjs` `copyStopped`). A read My Cloud does
not answer is asked again after 5, 15, 30 and 60 seconds (`patientSession`, as in a move), and each read does so, so a
Cloud that stops mid-copy is said after a few minutes.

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
